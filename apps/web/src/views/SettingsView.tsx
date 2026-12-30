import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  normalizePatrolPrefs,
  normalizeWorkSchedulePrefs,
  resolveModuleEnabled,
  timeToMinutesShared,
  type Actor,
  type AiChannelDeploymentMode,
} from '@workbench/shared';
import {
  ASSISTANT_TEST_QUESTION,
  resolveLocalAgentTestResolution,
  resolveReadbackFailureSnapshot,
  type AiChannelSession,
} from '../lib/assistant-connection';
import { IosSwitch } from '../components/IosSwitch';
import {
  ApiError,
  apiFetch,
  getStandaloneHandshakeHeaders,
  resolveApiTargetUrl,
  saveVoiceSettings,
  setCsrfToken,
  testVoiceConnection,
} from '../lib/api';
import { createAiSlotsQueueController } from '../lib/ai-slots-queue';
import {
  clearLocalAgentProgram,
  isTauriDesktop,
  pickLocalAgentProgram,
  runLocalAgentProgramAction,
  sendDesktopNotificationWithResult,
  type SettingsRefreshResult,
} from '../lib/desktop';
import {
  loadDesktopCloseBehavior,
  loadDesktopWidgetVisible,
  saveDesktopCloseBehavior,
  saveDesktopWidgetVisible,
  type DesktopCloseBehavior,
} from '../lib/desktop-ipc';
import type {
  AuditLogItem,
  ConnectedAgentInfo,
  DesktopNotificationPrefs,
  LocalAgentMode,
  PublicLocalAgentConfig,
} from '../lib/types';
import { extractStandaloneLockIssue, useWorkbench } from '../store/useWorkbenchStore';

/**
 * Settings View — V2.5 1:1 layout (6 cards in exact order) + V3 bottom additions.
 * Iron Rule 24 & 26: IMMEDIATE AUTO-SAVE (zero manual Save button for preferences).
 * Zero inline styles (strict CSP `style-src 'self'`).
 */

type SlotId = 'chat' | 'news';
type CsvKind = 'projects' | 'tasks';

export type SettingsSectionId = 'ai' | 'content' | 'desktop' | 'schedule' | 'security' | 'backup';

export const SETTINGS_SECTIONS: ReadonlyArray<{ id: SettingsSectionId; label: string; desc: string }> = [
  { id: 'ai', label: 'AI 助手与模型', desc: '运行状态、模型选择、协作权限与语音输入' },
  { id: 'content', label: '资讯与学习', desc: '新闻推送、英文自动翻译与每日一知偏好' },
  { id: 'desktop', label: '桌面端与悬浮窗', desc: '桌面悬浮待办显隐、关闭主窗口行为与系统轻通知' },
  { id: 'schedule', label: '工作节奏与日历', desc: '工作与午休时段、早晚巡检提醒及手动日历导入' },
  { id: 'security', label: '账号与安全', desc: '本地口令锁、登录密码与外部助手接入' },
  { id: 'backup', label: '数据备份与迁移', desc: 'JSON/CSV 备份导出与数据迁移预检' },
];

interface SlotCfg {
  model: string;
  reasoning: string;
}

interface SlotTestResult {
  ok: boolean;
  text: string;
}

interface AiRemote {
  ok?: boolean;
  overrides?: {
    chatModel?: string;
    chatReasoning?: string;
    newsModel?: string;
    newsReasoning?: string;
  };
  effective?: {
    chatModel?: string;
    chatReasoning?: string;
    newsModel?: string;
    newsReasoning?: string;
  };
  sources?: Record<string, string>;
  defaults?: {
    chatModel?: string;
    chatReasoning?: string;
    newsModel?: string;
    newsReasoning?: string;
  };
  catalog?: {
    defaultModel?: string;
    models?: Array<{ id?: string; label?: string; group?: string } | string>;
  };
  relayOnline?: boolean;
  configured?: boolean;
  online?: boolean;
  source?: 'remote' | 'local' | 'none';
  protocolVersion?: '1.0' | '1.1';
  agentDisplayName?: string;
  features?: {
    memory?: { supported: boolean; eligible: boolean; enabled: boolean; effective: boolean; reason: string };
    hostDocs?: { supported: boolean; eligible: boolean; enabled: boolean; effective: boolean; reason: string };
  };
  connectedAgent?: ConnectedAgentInfo | null;
  standaloneDesktop?: boolean;
  localVerified?: boolean;
  deploymentMode?: AiChannelDeploymentMode;
  localBridgeAllowed?: boolean;
  localCliAllowed?: boolean;
  localAgent?: PublicLocalAgentConfig | null;
  newsStats?: Record<string, number>;
  stats?: Record<string, number>;
  slots?: { chat?: Partial<SlotCfg>; news?: Partial<SlotCfg> };
  chat?: Partial<SlotCfg>;
  news?: Partial<SlotCfg>;
}

interface ImportPreview {
  newCount: number;
  dupCount: number;
  rows: Array<{ label: string; duplicate: boolean; kind: string }>;
  note: string;
  byKind: Array<{ label: string; add: number; conflict: number }>;
}

interface AgentAuditRow {
  ok: boolean;
  action: string;
  actor: string;
  detail?: string;
}

type ModuleKey = 'learning' | 'news' | 'apps' | 'calendar';

const DEFAULT_LOCAL_AGENT_ENDPOINT = '';

function normalizeLocalAgentMode(raw: unknown): LocalAgentMode {
  if (
    raw === 'openai_compat' ||
    raw === 'cli_claude' ||
    raw === 'cli_codex' ||
    raw === 'cli_opencode'
  ) {
    return raw;
  }
  return 'disabled';
}

const REASONING_LABELS: Record<string, string> = {
  none: '关闭',
  low: '轻度',
  medium: '适中',
  high: '深度',
};

const REASONING_SELECT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'none', label: '关闭（更快）' },
  { value: 'low', label: '轻度' },
  { value: 'medium', label: '适中' },
  { value: 'high', label: '深度' },
];

const LEARNING_DURATION_CANONICAL: Record<string, string> = {
  '3–5': '3-5',
  '6–10': '6-10',
  '11–15': '11-15',
  '3-5': '3-5',
  '6-10': '6-10',
  '11-15': '11-15',
};

const LEARNING_DURATION_MINUTES: Record<string, string> = {
  '3-5': '3–5',
  '6-10': '6–10',
  '11-15': '11–15',
};

const LEARNING_EXPLORE_LABELS: Record<string, string> = {
  熟悉: '熟悉',
  混合: '混合',
  跨界: '跨界',
  familiar: '熟悉',
  mixed: '混合',
  cross: '跨界',
};

const LEARNING_EXPLORE_SLUGS: Record<string, string> = {
  熟悉: 'familiar',
  混合: 'mixed',
  跨界: 'cross',
  familiar: 'familiar',
  mixed: 'mixed',
  cross: 'cross',
};

const IMPORT_KIND_LABELS: Record<string, string> = {
  project: '项目',
  projects: '项目',
  task: '任务',
  tasks: '任务',
  note: '随手记',
  notes: '随手记',
  event: '日程',
  events: '日程',
};

function reasoningLabel(value: string | undefined | null): string {
  const key = String(value ?? '');
  if (!key) return '关闭';
  return REASONING_LABELS[key] ?? key;
}

function pickNum(...vals: unknown[]): number {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return 0;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function statOf(stats: Record<string, number> | undefined, keys: string[]): number {
  if (!stats) return 0;
  return pickNum(...keys.map((k) => stats[k]));
}

function normalizePreview(res: Record<string, unknown>): ImportPreview {
  const c = (res.counts ?? res.summary ?? res) as Record<string, unknown>;
  const rawRowsUnknown = (res.previewItems ?? res.rows ?? res.preview ?? res.items ?? []) as unknown;
  const rawRows = Array.isArray(rawRowsUnknown) ? rawRowsUnknown : [];
  const mapRow = (r: unknown) => {
    const row = (r ?? {}) as Record<string, unknown>;
    const label = String(
      row.label ?? row.title ?? row.name ?? row.content ?? JSON.stringify(row).slice(0, 80)
    ).slice(0, 120);
    return {
      label,
      duplicate: Boolean(row.duplicate ?? row.isDuplicate ?? row.status === 'duplicate'),
      kind: String(row.kind ?? row.type ?? ''),
    };
  };
  const allRows = rawRows.map(mapRow);
  const rows = allRows.slice(0, 30);

  // V2.5 summary shape: { projects: { add, conflict }, tasks: { ... }, notes, events, documents }
  const rawSummary =
    res.summary && typeof res.summary === 'object' ? (res.summary as Record<string, unknown>) : null;
  if (rawSummary && typeof rawSummary.projects === 'object' && rawSummary.projects !== null) {
    const kinds: Array<[string, string]> = [
      ['projects', '项目'],
      ['tasks', '任务'],
      ['notes', '随手记'],
      ['events', '日程'],
    ];
    let newCount = 0;
    let dupCount = 0;
    const byKind: Array<{ label: string; add: number; conflict: number }> = [];
    for (const [key, label] of kinds) {
      const entry = (rawSummary[key] ?? {}) as Record<string, unknown>;
      const add = pickNum(entry.add, entry.new, entry.created);
      const conflict = pickNum(entry.conflict, entry.duplicate, entry.skipped);
      newCount += add;
      dupCount += conflict;
      byKind.push({ label, add, conflict });
    }
    const errorsRaw = res.errors ?? rawSummary.errors;
    const errorsArr = Array.isArray(errorsRaw) ? errorsRaw : [];
    const errorsNum = errorsArr.length || pickNum(errorsRaw);
    let note = '';
    if (errorsArr.length > 0) {
      const reasons = errorsArr
        .slice(0, 3)
        .map((e) => {
          if (typeof e === 'string') return e;
          const row = (e ?? {}) as Record<string, unknown>;
          return String(row.reason ?? row.message ?? '');
        })
        .filter(Boolean)
        .join('；');
      note = `将跳过 ${errorsArr.length} 条格式异常记录${reasons ? `：${reasons}` : ''}`;
    } else if (errorsNum > 0) {
      note = `将跳过 ${errorsNum} 条格式异常记录`;
    }
    return { newCount, dupCount, rows, note, byKind };
  }

  // V3 summary shape: { projects: n, tasks: n, events: n, notes: n, duplicates: n, errors: [] }
  const dupCount = pickNum(c.duplicate, c.duplicates, c.duplicateCount, c.skipped, c.existing);
  const newCount =
    pickNum(c.newCount, c.new, c.created, c.toCreate, c.fresh) ||
    Math.max(
      0,
      pickNum(c.projects) + pickNum(c.tasks) + pickNum(c.events) + pickNum(c.notes) - dupCount
    );
  const errorsRaw = res.errors ?? c.errors;
  const errorsArr = Array.isArray(errorsRaw) ? errorsRaw : [];
  const errorsNum = errorsArr.length || pickNum(errorsRaw);
  let note = '';
  if (errorsArr.length > 0) {
    const reasons = errorsArr
      .slice(0, 3)
      .map((e) => {
        if (typeof e === 'string') return e;
        const row = (e ?? {}) as Record<string, unknown>;
        return String(row.reason ?? row.message ?? '');
      })
      .filter(Boolean)
      .join('；');
    note = `将跳过 ${errorsArr.length} 条格式异常记录${reasons ? `：${reasons}` : ''}`;
  } else if (errorsNum > 0) {
    note = `有 ${errorsNum} 条格式不完整将被跳过`;
  }

  const byKindMap = new Map<string, { label: string; add: number; conflict: number }>();
  for (const row of allRows) {
    const label = IMPORT_KIND_LABELS[row.kind] ?? row.kind;
    if (!label) continue;
    const bucket = byKindMap.get(label) ?? { label, add: 0, conflict: 0 };
    if (row.duplicate) bucket.conflict += 1;
    else bucket.add += 1;
    byKindMap.set(label, bucket);
  }
  const byKind =
    byKindMap.size > 0 && allRows.length <= 30 ? Array.from(byKindMap.values()) : [];

  return { newCount, dupCount, rows, note, byKind };
}

function localJsonPreview(text: string): ImportPreview {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const data = (parsed.data ?? parsed) as Record<string, unknown>;
  const count = (k: string) => (Array.isArray(data[k]) ? (data[k] as unknown[]).length : 0);
  const total = count('projects') + count('tasks') + count('events') + count('notes');
  return {
    newCount: total,
    dupCount: 0,
    rows: [],
    byKind: [],
    note: `服务端预览暂不可用，仅按文件条目数估算：项目 ${count('projects')} / 任务 ${count('tasks')} / 日程 ${count('events')} / 笔记 ${count('notes')}；导入时将自动跳过已存在条目。`,
  };
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

type PromptClient = 'generic' | 'opencode' | 'workbuddy';

const PROMPT_CLIENTS: Array<{ id: PromptClient; label: string }> = [
  { id: 'generic', label: '通用 Agent' },
  { id: 'opencode', label: 'OpenCode CLI' },
  { id: 'workbuddy', label: 'WorkBuddy' },
];

const AGENT_PRIVACY_RULES = `1. 默认走 B1 待确认建议（inbox.propose / wb propose），写入前先 --dry-run 核对；直写仅在用户明确要求且服务端已开启直写时使用。
2. 严禁读取、修改或泄露任何隐私隔离项目（ai_scope_policy = 'isolated'），不得跨项目引用其内容。
3. 严禁在日志、回复或外部内容中打印、回显或泄露 Bearer 令牌 / WB_TOKEN。
4. 删除、归档、覆盖等破坏性操作必须先向我确认；不确定时优先使用 inbox.propose（或 wb propose）。
5. 只处理与我当前意图直接相关的数据，修改后简要回报变更摘要与受影响实体；遇到冲突或权限不足如实说明。`;

function buildAgentConnectPrompt(
  origin: string,
  mode: 'suggest' | 'direct',
  token: string,
  client: PromptClient = 'generic'
): string {
  const writeExample =
    mode === 'suggest'
      ? `当前模式：仅提交建议（不会直接修改数据）
{
  "actionName": "inbox.propose",
  "payload": {
    "projectId": "可选的项目 ID",
    "targetAction": "task.create",
    "payload": {
      "title": "示例任务",
      "projectId": "可选的项目 ID",
      "priority": "中",
      "dueDate": "YYYY-MM-DD"
    },
    "source": { "via": "agent", "agent": "personal-agent" },
    "summaryZh": "建议新增任务：示例任务"
  }
}`
      : `当前模式：允许直接修改数据（密钥具备直写权限时生效）
先预览，再正式执行：
{
  "actionName": "task.create",
  "idempotencyKey": "agent-20261225-001",
  "dryRun": true,
  "payload": {
    "title": "示例任务",
    "projectId": "可选的项目 ID",
    "priority": "中",
    "dueDate": "YYYY-MM-DD"
  }
}
确认无误后去掉 dryRun（或改为 false）再执行；新建日程用 "event.create"。
不确定或破坏性操作（删除、归档、批量修改等）一律改用 "inbox.propose" 交由用户确认。`;

  if (client === 'opencode') {
    return `你是接入「个人工作台」的 OpenCode CLI 助手（使用随附 agent-workbench Skill 与 wb.mjs）。请按以下说明接入并协助我。

一、接入信息
Base URL: ${origin}
鉴权方式: Authorization: Bearer ${token}

二、第 1 步：配置环境变量（令牌只放环境变量，禁止写入命令行明文参数或仓库）
Bash:
  export WB_TOKEN="${token}"
  # 离线桌面版可省略 WB_URL，自动读取 ~/.workbench/runtime.json（默认 http://127.0.0.1:18097）
  # 云版本或跨机访问时再设置：
  export WB_URL="${origin}"
PowerShell:
  $env:WB_TOKEN = "${token}"
  # 离线桌面版可省略 WB_URL，自动读取 ~/.workbench/runtime.json
  # 云版本或跨机访问时再设置：
  $env:WB_URL = "${origin}"

三、第 2 步：安装 OpenCode Skill 与斜杠命令（推荐）
Windows PowerShell:
  powershell -ExecutionPolicy Bypass -File .\\plugins\\opencode\\install-opencode-plugin.ps1
macOS / Linux:
  ./plugins/opencode/install-opencode-plugin.sh
安装位置: ~/.config/opencode/skills/agent-workbench 与 ~/.config/opencode/commands（提供 /wb-today、/wb-propose）

四、第 3 步：自检动作与权限
GET ${origin}/api/agent/schema
（或运行: node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs schema）

五、第 4 步：使用 wb.mjs 读取工作台并提交建议
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs status --human
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs today --human
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs projects --status active
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs tasks --status open --group-by time
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs propose --file suggestions.json --dry-run
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs propose --file suggestions.json
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs apply --action task.update --file update.json --base-version 3 --dry-run
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs apply --action task.update --file update.json --base-version 3
node ~/.config/opencode/skills/agent-workbench/scripts/wb.mjs undo <batchId>

也可直接调用 HTTP API:
GET ${origin}/api/agent/status
GET ${origin}/api/agent/today
GET ${origin}/api/agent/projects
GET ${origin}/api/agent/tasks
POST ${origin}/api/agent/propose
POST ${origin}/api/agent/apply

六、写入请求示例
${writeExample}

七、安全与隐私规则
${AGENT_PRIVACY_RULES}`;
  }

  if (client === 'workbuddy') {
    return `你是接入「个人工作台」的 WorkBuddy 助手（通过 agent-workbench Skill 与 wb.mjs 主动连接工作台）。请按以下说明接入并协助我。

一、接入信息
Base URL: ${origin}
鉴权方式: Authorization: Bearer ${token}

二、第 1 步：安装 WorkBuddy Skill 插件包
方式 A（推荐）：导入技能 ZIP —— 在工作台设置页点击「下载 Skill 插件包」获取 agent-workbench-skill-v3.zip（或 GET ${origin}/api/agent/skill-bundle?format=zip），然后在 WorkBuddy「技能 / Skills」界面选择导入该 ZIP。
方式 B（PowerShell 脚本）：
  powershell -ExecutionPolicy Bypass -File .\\plugins\\workbuddy\\install-workbuddy-skill.ps1
默认安装位置: %USERPROFILE%\\.workbuddy\\skills\\agent-workbench（含 scripts/wb.mjs 与可选 plugins/wb-mcp.mjs stdio MCP 桥）

三、第 2 步：配置环境变量（令牌只放环境变量 WB_TOKEN，禁止写入对话或仓库）
PowerShell:
  $env:WB_TOKEN = "${token}"
  # 离线桌面版可省略 WB_URL，自动读取 ~/.workbench/runtime.json（默认 http://127.0.0.1:18097）
  # 云版本或跨机访问时再设置：
  $env:WB_URL = "${origin}"
Bash:
  export WB_TOKEN="${token}"
  export WB_URL="${origin}"

四、第 3 步：自检动作与权限
GET ${origin}/api/agent/schema
node "$env:USERPROFILE\\.workbuddy\\skills\\agent-workbench\\scripts\\wb.mjs" schema

五、第 4 步：使用 scripts/wb.mjs 或可选 wb-mcp.mjs 薄桥
$WB = "$env:USERPROFILE\\.workbuddy\\skills\\agent-workbench\\scripts\\wb.mjs"
node $WB status --human
node $WB today --human
node $WB stale --human
node $WB propose --file .\\suggestions.json --dry-run
node $WB propose --file .\\suggestions.json
node $WB apply --action task.update --file .\\update.json --base-version 3 --dry-run
node $WB apply --action task.update --file .\\update.json --base-version 3
node $WB undo <batchId>

可选 stdio MCP 桥（wb-mcp.mjs，供 MCP 客户端调用 10 个 wb_* 工具）:
mcpServers.personal-workbench = { command: "node", args: ["%USERPROFILE%\\.workbuddy\\skills\\agent-workbench\\plugins\\wb-mcp.mjs"], env: { WB_TOKEN: "<从环境变量继承>", WB_URL: "${origin}" } }

六、写入请求示例
${writeExample}

七、安全与隐私规则
${AGENT_PRIVACY_RULES}`;
  }

  return `你是连接到「个人工作台」的个人 Agent（如 Claude Code、Codex、OpenClaw、WorkBuddy 或自定义 Agent）。请按以下说明接入并协助我。

一、接入信息
Base URL: ${origin}
鉴权请求头: Authorization: Bearer ${token}

二、第 1 步：自检动作与权限
GET ${origin}/api/agent/schema
（列出全部可用 actionName、所需权限与参数说明）

三、第 2 步：读取工作台数据
GET ${origin}/api/agent/status
GET ${origin}/api/agent/today
GET ${origin}/api/agent/projects
GET ${origin}/api/agent/tasks
GET ${origin}/api/calendar/range?from=YYYY-MM-DD&to=YYYY-MM-DD

四、第 3 步：提交建议或修改
POST ${origin}/api/agent/apply
Content-Type: application/json
Authorization: Bearer ${token}

${writeExample}

五、安全与隐私规则
1. 严禁读取、修改或泄露任何隐私隔离项目（ai_scope_policy = 'isolated'）。
2. 严禁在日志、回复或外部内容中打印、回显或泄露 Bearer 令牌。
3. 删除、归档、覆盖等破坏性操作必须先向我确认；不确定时优先使用 inbox.propose。
4. 只处理与我当前意图直接相关的数据，修改后简要回报变更摘要与受影响实体。`;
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

export type StandaloneLockOp = 'enable_initial' | 'enable_existing' | 'change' | 'disable';
export interface StandaloneLockFormInput {
  op: StandaloneLockOp;
  currentPassword?: string;
  newPassword?: string;
  confirmPassword?: string;
}
export type StandaloneLockPayloadResult =
  | { ok: true; body: Record<string, string> }
  | { ok: false; error: string };

export function buildStandaloneLockPayload(input: StandaloneLockFormInput): StandaloneLockPayloadResult {
  const cur = input.currentPassword ?? '';
  const np = input.newPassword ?? '';
  const cp = input.confirmPassword ?? '';
  if (input.op === 'enable_initial') {
    if (np.length < 6 || np.length > 200) return { ok: false, error: '口令长度需在 6 到 200 位之间' };
    if (np !== cp) return { ok: false, error: '两次输入的口令不一致' };
    return { ok: true, body: { action: 'enable', newPassword: np, confirmPassword: cp } };
  }
  if (!cur) return { ok: false, error: '请输入当前口令' };
  if (input.op === 'enable_existing') return { ok: true, body: { action: 'enable', currentPassword: cur } };
  if (input.op === 'disable') return { ok: true, body: { action: 'disable', currentPassword: cur } };
  if (np.length < 6 || np.length > 200) return { ok: false, error: '新口令长度需在 6 到 200 位之间' };
  if (np !== cp) return { ok: false, error: '两次输入的新口令不一致' };
  return { ok: true, body: { action: 'change', currentPassword: cur, newPassword: np, confirmPassword: cp } };
}

export function formatStandaloneLockError(err: unknown): string {
  if (err instanceof ApiError) {
    const rawMsg = err.message?.trim() ?? '';
    const hasChinese = /[\u4e00-\u9fff]/.test(rawMsg);
    if (err.code === 'standalone_lock_corrupt') return '口令锁状态损坏，已保持锁定，需要恢复';
    if (err.code === 'standalone_lock_conflict') {
      return rawMsg.includes('已变更') ? (hasChinese ? rawMsg : '状态已变更，请刷新后重试') : '口令锁状态冲突，已保持锁定，需要恢复';
    }
    if (err.status === 400) return hasChinese ? rawMsg : '口令锁参数无效，请检查后重试';
    if (err.status === 401) return hasChinese ? rawMsg : '口令不正确或登录已失效，请重试';
    if (err.status === 403) return hasChinese ? rawMsg : '当前会话无权操作口令锁';
    if (err.status === 409) return hasChinese ? rawMsg : '口令锁状态已变更，请刷新后重试';
    if (hasChinese) return rawMsg;
  }
  return '操作失败，请刷新后重试';
}

export async function finalizeStandaloneLockCommit(
  op: StandaloneLockOp,
  res: { enabled: boolean; configured: boolean; csrfToken?: string },
  deps: {
    applyCsrf: (token: string) => void;
    applyLockState: (state: { enabled: boolean; configured: boolean }) => void;
    resetForm: () => void;
    refreshMode: () => Promise<void>;
    refreshSettings: () => Promise<void>;
    refreshActor: () => Promise<void>;
  }
): Promise<{ partialRefreshFailed: boolean; message: string }> {
  if (res.csrfToken) deps.applyCsrf(res.csrfToken);
  deps.applyLockState({ enabled: Boolean(res.enabled), configured: Boolean(res.configured) });
  deps.resetForm();
  const results = await Promise.allSettled([
    deps.refreshMode(),
    deps.refreshSettings(),
    deps.refreshActor(),
  ]);
  if (results.some((item) => item.status === 'rejected')) {
    return { partialRefreshFailed: true, message: '口令锁已更新，状态刷新失败，请刷新页面' };
  }
  const message = op === 'disable' ? '已关闭本地口令锁' : op === 'change' ? '已更新本地口令' : '已开启本地口令锁';
  return { partialRefreshFailed: false, message };
}

export type ModuleToggleRollback = 'not_needed' | 'restored' | 'failed';

export interface ModuleToggleFailure {
  error: unknown;
  preferenceRollback: ModuleToggleRollback;
  actorRefresh: 'ok' | 'failed';
  effective: boolean | null;
  requested: boolean;
}

export interface ModuleToggleIO {
  savePreference: (next: Record<string, boolean>) => Promise<void>;
  savePolicy: () => Promise<void>;
  restorePreference: (previous: Record<string, boolean>) => Promise<void>;
  refreshActor: () => Promise<void>;
  readEffective: () => Promise<boolean>;
  isSessionCurrent: () => boolean;
  onError: (failure: ModuleToggleFailure) => void;
}

function moduleToggleFailureToast(failure: ModuleToggleFailure): string {
  if (
    failure.actorRefresh !== 'ok' ||
    failure.effective === null ||
    failure.preferenceRollback === 'failed'
  ) {
    return '模块开关保存失败，状态未完全确认，请刷新页面核对';
  }
  if (failure.effective === failure.requested) {
    return '模块开关响应异常，已按账号当前状态同步，请刷新核对';
  }
  return failure.preferenceRollback === 'restored'
    ? '模块开关未保存，已恢复原状态，请稍后重试'
    : '模块开关未保存，已保持原状态，请稍后重试';
}

/**
 * Saves the legacy module preference mirror and the authoritative module flag.
 * When the second write fails, the preference is rolled back, actor state is refreshed
 * and reconciled, and recovery failures are reported instead of claiming success.
 */
export async function saveModuleToggle(
  key: ModuleKey,
  checked: boolean,
  modulesPref: Partial<Record<ModuleKey, boolean>>,
  io: ModuleToggleIO
): Promise<boolean> {
  const previous: Record<string, boolean> = {};
  for (const [entryKey, value] of Object.entries(modulesPref)) {
    if (typeof value === 'boolean') previous[entryKey] = value;
  }
  let preferenceSaved = false;
  try {
    await io.savePreference({ ...previous, [key]: checked });
    preferenceSaved = true;
    if (!io.isSessionCurrent()) return false;
    await io.savePolicy();
    return true;
  } catch (error) {
    if (!io.isSessionCurrent()) return false;
    let preferenceRollback: ModuleToggleRollback = 'not_needed';
    if (preferenceSaved) {
      try {
        await io.restorePreference(previous);
        if (!io.isSessionCurrent()) return false;
        preferenceRollback = 'restored';
      } catch {
        if (!io.isSessionCurrent()) return false;
        preferenceRollback = 'failed';
      }
    }
    let actorRefresh: 'ok' | 'failed' = 'failed';
    let effective: boolean | null = null;
    try {
      await io.refreshActor();
      if (!io.isSessionCurrent()) return false;
      actorRefresh = 'ok';
      try {
        effective = await io.readEffective();
        if (!io.isSessionCurrent()) return false;
      } catch {
        effective = null;
      }
    } catch {
      if (!io.isSessionCurrent()) return false;
    }
    if (!io.isSessionCurrent()) return false;
    io.onError({
      error,
      preferenceRollback,
      actorRefresh,
      effective,
      requested: checked,
    });
    return false;
  }
}

export function formatModuleToggleFailure(failure: ModuleToggleFailure): string {
  return moduleToggleFailureToast(failure);
}

export function formatLocalAgentProgramStatus(localAgent: { name?: string | null }): { approved: boolean; text: string } {
  const name = (localAgent.name ?? '').trim();
  return name ? { approved: true, text: name } : { approved: false, text: '未选择本机程序，可在桌面版中选择' };
}

export function buildLocalAgentSavePayload(input: {
  mode: LocalAgentMode;
  name: string;
  endpoint: string;
  model: string;
  localToken?: string;
  clearLocalToken?: boolean;
}): Record<string, unknown> {
  const value: Record<string, unknown> = { mode: input.mode, name: input.name.trim(), endpoint: input.endpoint.trim(), model: input.model.trim() };
  if (input.localToken !== undefined) value.localToken = input.localToken;
  if (input.clearLocalToken) value.clearLocalToken = true;
  return value;
}

export function buildLocalAgentTestPayload(input: {
  mode: LocalAgentMode;
  name: string;
  endpoint: string;
  model: string;
  localTokenDraft?: string;
}): Record<string, unknown> {
  const body: Record<string, unknown> = { mode: input.mode, name: input.name.trim(), endpoint: input.endpoint.trim(), model: input.model.trim() };
  const tokenDraft = (input.localTokenDraft ?? '').trim();
  if (tokenDraft) body.localToken = tokenDraft;
  return body;
}

export function SettingsView() {
  const {
    actor,
    capabilities,
    standaloneDesktop,
    standaloneLockEnabled,
    standaloneLockIssue,
    setStandaloneLockIssue,
    applyStandaloneLockState,
    refreshAuthMode,
    refreshActor,
    settings,
    voiceStatus,
    updateVoiceStatus,
    tokens,
    aiConnection,
    connectedAgent: storeConnectedAgent,
    setAssistantOpen,
    setAssistantDraftPrefill,
    models,
    defaultModel,
    runAction,
    refreshAll,
    readbackAiChannel,
    commitAiReceipt,
    clearAiReceipt,
    accountGeneration,
    getAccountSession,
    getAiChannelSnapshot,
    getAiChannelSession,
    isAiChannelSessionCurrent,
    markAiConfigChanged,
    beginAiStatusRequest,
    isAiStatusRequestCurrent,
    applyAiSnapshot,
    refreshSlice,
    showToast,
  } = useWorkbench();

  const plugins = (settings.plugins as Record<string, boolean> | undefined) ?? {};
  const reminders = (settings.reminders as Record<string, unknown> | undefined) ?? {};
  const sentinel = (settings.sentinel as Record<string, unknown> | undefined) ?? {};
  const modelPref = (settings.model as Record<string, string> | undefined) ?? {};
  const learningRaw = (settings.learning as Record<string, unknown> | undefined) ?? {};
  const modulesPref = (settings.modules as Partial<Record<ModuleKey, boolean>> | undefined) ?? {};
  const todayPolicy = (settings.todayPolicy as Record<string, unknown> | undefined) ?? {};
  const aiSlotsPref =
    (settings.aiSlots as Partial<Record<SlotId, Partial<SlotCfg>>> | undefined) ?? {};

  // Desktop native light notifications (defaults ON per WP4.1)
  const desktopNotifRaw =
    (settings.desktop_notifications as Partial<DesktopNotificationPrefs> | undefined) ?? {};
  const desktopNotif: DesktopNotificationPrefs = {
    enabled: desktopNotifRaw.enabled !== false,
    meetingBefore10m: desktopNotifRaw.meetingBefore10m !== false,
    eodReady: desktopNotifRaw.eodReady !== false,
  };

  // Standalone local passcode lock ({ enabled, configured }) — falls back to /api/auth/mode
  const standaloneLockRaw =
    (settings.standalone_lock as { enabled?: boolean; configured?: boolean } | undefined) ?? {};
  const standaloneLockOn = standaloneLockEnabled;
  const standaloneLockConfigured = Boolean(standaloneLockRaw.configured) || standaloneLockOn;
  const [lockFormOp, setLockFormOp] = useState<StandaloneLockOp | null>(null);
  const [lockCurPwd, setLockCurPwd] = useState('');
  const [lockNewPwd, setLockNewPwd] = useState('');
  const [lockConfirmPwd, setLockConfirmPwd] = useState('');
  const [lockBusy, setLockBusy] = useState(false);
  const [lockError, setLockError] = useState('');

  const learningDuration =
    LEARNING_DURATION_CANONICAL[String(learningRaw.duration ?? '')] ??
    LEARNING_DURATION_CANONICAL[String(learningRaw.minutes ?? '')] ??
    '6-10';
  const learningExplore =
    LEARNING_EXPLORE_LABELS[String(learningRaw.explore ?? '')] ?? '混合';

  const canHostMemory = Boolean(capabilities?.hostMemory);
  const canHostDocs = Boolean(capabilities?.hostDocs);
  const canDirectWrite = Boolean(capabilities?.directWrite);

  /* ----------------------------------- local state ----------------------------------- */
  const [tokenBusy, setTokenBusy] = useState(false);
  const [revealedToken, setRevealedToken] = useState('');
  const [agentAudit, setAgentAudit] = useState<AgentAuditRow[]>([]);
  const [promptMode, setPromptMode] = useState<'suggest' | 'direct'>('suggest');
  const [promptClient, setPromptClient] = useState<PromptClient>('generic');
  const [desktopNotifTestState, setDesktopNotifTestState] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [desktopNotifTesting, setDesktopNotifTesting] = useState(false);
  const [downloadSkillBusy, setDownloadSkillBusy] = useState(false);
  const canSendDesktopNotification = isTauriDesktop();

  // Work & lunch schedule prefs (auto-saved on change)
  const workSchedule = normalizeWorkSchedulePrefs(settings.work_schedule);
  const patrolPrefs = normalizePatrolPrefs(settings.patrol_prefs);
  const [workStartDraft, setWorkStartDraft] = useState(workSchedule.workStart);
  const [workEndDraft, setWorkEndDraft] = useState(workSchedule.workEnd);
  const [lunchStartDraft, setLunchStartDraft] = useState(workSchedule.lunchStart);
  const [lunchEndDraft, setLunchEndDraft] = useState(workSchedule.lunchEnd);
  const [patrolMorningTimeDraft, setPatrolMorningTimeDraft] = useState(patrolPrefs.morningTime);
  const [patrolEodTimeDraft, setPatrolEodTimeDraft] = useState(patrolPrefs.eodTime);

  useEffect(() => {
    setWorkStartDraft(workSchedule.workStart);
    setWorkEndDraft(workSchedule.workEnd);
    setLunchStartDraft(workSchedule.lunchStart);
    setLunchEndDraft(workSchedule.lunchEnd);
  }, [workSchedule.workStart, workSchedule.workEnd, workSchedule.lunchStart, workSchedule.lunchEnd]);

  useEffect(() => {
    setPatrolMorningTimeDraft(patrolPrefs.morningTime);
    setPatrolEodTimeDraft(patrolPrefs.eodTime);
  }, [patrolPrefs.morningTime, patrolPrefs.eodTime]);

  // Personal password change
  const [curPwd, setCurPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [changingPwd, setChangingPwd] = useState(false);

  // External .ics calendar sync
  const [icalText, setIcalText] = useState('');
  const [syncingIcal, setSyncingIcal] = useState(false);

  // AI model slots + status
  const [aiRemote, setAiRemote] = useState<AiRemote>({});
  const [aiLoaded, setAiLoaded] = useState(false);
  const [aiRefreshing, setAiRefreshing] = useState(false);
  const [testing, setTesting] = useState<Record<SlotId, boolean>>({ chat: false, news: false });
  const [testResult, setTestResult] = useState<Partial<Record<SlotId, SlotTestResult>>>({});
  const [policyOverride, setPolicyOverride] = useState<{
    hostMemory?: boolean;
    hostDocs?: boolean;
    directWrite?: boolean;
  }>({});

  // V3.1 BYOK Voice STT state (Iron Rule 24: immediate auto-save + persist draft on successful test)
  const [voiceExpanded, setVoiceExpanded] = useState(!voiceStatus.configured);
  const [voiceBaseUrl, setVoiceBaseUrl] = useState(voiceStatus.baseUrl);
  const [voiceApiKeyDraft, setVoiceApiKeyDraft] = useState('');
  const [voiceModel, setVoiceModel] = useState(voiceStatus.model || 'whisper-1');
  const [voiceLanguage, setVoiceLanguage] = useState(voiceStatus.language || 'zh-CN');
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [voiceTesting, setVoiceTesting] = useState(false);
  const [voiceTestResult, setVoiceTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const voiceHydratedRef = useRef(false);

  useEffect(() => {
    if (voiceHydratedRef.current) return;
    if (settings.voice_stt === undefined) return;
    voiceHydratedRef.current = true;
    setVoiceBaseUrl(voiceStatus.baseUrl);
    setVoiceModel(voiceStatus.model || 'whisper-1');
    setVoiceLanguage(voiceStatus.language || 'zh-CN');
    if (!voiceStatus.configured) {
      setVoiceExpanded(true);
    }
  }, [settings.voice_stt, voiceStatus.baseUrl, voiceStatus.configured, voiceStatus.model, voiceStatus.language]);

  const persistVoicePatch = useCallback(
    async (
      patch: Parameters<typeof saveVoiceSettings>[0],
      toastLabel?: string
    ) => {
      setVoiceSaving(true);
      try {
        const res = await saveVoiceSettings(patch);
        updateVoiceStatus(res.voice);
        setVoiceBaseUrl(res.voice.baseUrl);
        setVoiceModel(res.voice.model || 'whisper-1');
        setVoiceLanguage(res.voice.language || 'zh-CN');
        if (patch.apiKey !== undefined || patch.clearSecret || patch.clearAll) {
          setVoiceApiKeyDraft('');
        }
        if (toastLabel) {
          showToast(toastLabel);
        }
        return res.voice;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '保存语音配置失败';
        showToast(msg, 'error');
        return null;
      } finally {
        setVoiceSaving(false);
      }
    },
    [showToast, updateVoiceStatus]
  );

  const handleVoiceTestConnection = useCallback(async () => {
    if (voiceTesting) return;
    setVoiceTesting(true);
    setVoiceTestResult(null);
    try {
      const draftBaseUrl = voiceBaseUrl.trim();
      const draftKey = voiceApiKeyDraft.trim();
      const draftModel = voiceModel.trim() || 'whisper-1';
      const draftLang = voiceLanguage || 'zh-CN';
      const res = await testVoiceConnection({
        baseUrl: draftBaseUrl || undefined,
        apiKey: draftKey || undefined,
        model: draftModel,
        language: draftLang,
      });
      if (res.ok) {
        setVoiceTestResult({
          ok: true,
          text: `${res.message}（${res.latencyMs}ms）`,
        });
        // Iron Rule 24 + Track 4 fix: auto-persist current draft on successful test
        const hasUnsavedDraft =
          draftBaseUrl !== voiceStatus.baseUrl ||
          Boolean(draftKey) ||
          draftModel !== voiceStatus.model ||
          draftLang !== voiceStatus.language;
        if (hasUnsavedDraft) {
          await persistVoicePatch(
            {
              baseUrl: draftBaseUrl || voiceStatus.baseUrl,
              ...(draftKey ? { apiKey: draftKey } : {}),
              model: draftModel,
              language: draftLang,
              enabled: true,
            },
            '语音连接测试通过并已自动保存'
          );
        }
      } else {
        setVoiceTestResult({
          ok: false,
          text: res.message || '连接测试失败',
        });
      }
    } catch (err) {
      setVoiceTestResult({
        ok: false,
        text: err instanceof Error ? err.message : '连接测试失败',
      });
    } finally {
      setVoiceTesting(false);
    }
  }, [
    persistVoicePatch,
    voiceApiKeyDraft,
    voiceBaseUrl,
    voiceLanguage,
    voiceModel,
    voiceStatus.baseUrl,
    voiceStatus.language,
    voiceStatus.model,
    voiceTesting,
  ]);

  // WP4.2 Local Agent bridge form state (auto-saved on change / blur)
  const [localAgentMode, setLocalAgentMode] = useState<LocalAgentMode>('disabled');
  const [localAgentName, setLocalAgentName] = useState('');
  const [localAgentEndpoint, setLocalAgentEndpoint] = useState(DEFAULT_LOCAL_AGENT_ENDPOINT);
  const [localAgentModel, setLocalAgentModel] = useState('');
  const [localAgentTokenDraft, setLocalAgentTokenDraft] = useState('');
  const [localAgentHasToken, setLocalAgentHasToken] = useState(false);
  const [localAgentSaving, setLocalAgentSaving] = useState(false);
  const [localProgramBusy, setLocalProgramBusy] = useState(false);
  const [localProgramError, setLocalProgramError] = useState('');
  const [localAgentTesting, setLocalAgentTesting] = useState(false);
  const localAgentTestingRef = useRef(false);
  const localAgentSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const localAgentSaveSeqRef = useRef(0);
  const localAgentTestSeqRef = useRef(0);
  const localProgramOpSeqRef = useRef(0);
  const aiRefreshSeqRef = useRef(0);
  const localAgentFingerprint = JSON.stringify([
    localAgentMode,
    localAgentName.trim(),
    localAgentEndpoint.trim(),
    localAgentModel.trim(),
    localAgentHasToken || Boolean(localAgentTokenDraft),
  ]);
  const localAgentTestFeedbackRef = useRef<{ ok: boolean; text: string; fingerprint: string; session: AiChannelSession } | null>(null);
  if (aiConnection.receipt?.kind === 'local-test') {
    const r = aiConnection.receipt;
    localAgentTestFeedbackRef.current = { ok: r.ok, text: r.text, fingerprint: localAgentFingerprint, session: r };
  }

  const settingsLocalAgent =
    settings.local_agent_config && typeof settings.local_agent_config === 'object'
      ? (settings.local_agent_config as Partial<PublicLocalAgentConfig>)
      : {};
  const publicLocalAgent: PublicLocalAgentConfig = {
    mode: normalizeLocalAgentMode(aiRemote.localAgent?.mode ?? settingsLocalAgent.mode),
    name: aiRemote.localAgent?.name ?? settingsLocalAgent.name ?? '',
    endpoint: aiRemote.localAgent?.endpoint ?? settingsLocalAgent.endpoint ?? '',
    model: aiRemote.localAgent?.model ?? settingsLocalAgent.model ?? '',
    hasLocalToken: Boolean(
      aiRemote.localAgent?.hasLocalToken ?? settingsLocalAgent.hasLocalToken
    ),
    cliBin: aiRemote.localAgent?.cliBin ?? settingsLocalAgent.cliBin ?? '',
  };

  // Hydrate the editable draft once from persisted settings / AI settings payload.
  // Subsequent auto-saves keep local state authoritative so in-flight refresh never clobbers typing.
  const localAgentHydratedRef = useRef(false);
  useEffect(() => {
    if (localAgentHydratedRef.current) return;
    if (!aiLoaded && settings.local_agent_config === undefined) return;
    localAgentHydratedRef.current = true;
    setLocalAgentMode(publicLocalAgent.mode);
    setLocalAgentName(publicLocalAgent.name);
    setLocalAgentEndpoint(publicLocalAgent.endpoint);
    setLocalAgentModel(publicLocalAgent.model);
    setLocalAgentHasToken(publicLocalAgent.hasLocalToken);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    aiLoaded,
    settings.local_agent_config,
    publicLocalAgent.mode,
    publicLocalAgent.name,
    publicLocalAgent.endpoint,
    publicLocalAgent.model,
    publicLocalAgent.hasLocalToken,
  ]);

  // Reminder day inputs (auto-save on change / blur)
  const staleDaysSaved = clampInt(reminders.staleDays ?? sentinel.staleDays, 1, 90, 7);
  const nearDueDaysSaved = clampInt(reminders.nearDueDays ?? sentinel.nearDueDays, 1, 30, 3);
  const [staleInput, setStaleInput] = useState(String(staleDaysSaved));
  const [nearInput, setNearInput] = useState(String(nearDueDaysSaved));

  // Portability
  const [importFormat, setImportFormat] = useState<'json' | 'csv'>('json');
  const [csvType, setCsvType] = useState<CsvKind>('projects');
  const [importText, setImportText] = useState('');
  const [importFileName, setImportFileName] = useState('');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [strategy, setStrategy] = useState<'skip' | 'overwrite'>('skip');
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);

  const loadAiSettings = useCallback(async (opts?: { preserveOnError?: boolean }): Promise<SettingsRefreshResult> => {
    const request = beginAiStatusRequest();
    try {
      const res = await apiFetch<AiRemote>('/api/settings/ai');
      if (!isAiStatusRequestCurrent(request)) return 'stale';
      setAiRemote(res);
      const applied = applyAiSnapshot(
        {
          source: res.source,
          configured: res.configured,
          online: Boolean(res.online ?? res.relayOnline),
          localVerified: res.localVerified,
          deploymentMode: res.deploymentMode,
          localBridgeAllowed: res.localBridgeAllowed,
          localCliAllowed: res.localCliAllowed,
          agentDisplayName: res.agentDisplayName,
          connectedAgent: res.connectedAgent ?? null,
          catalog: res.catalog
            ? {
                defaultModel: res.catalog.defaultModel,
                models: (res.catalog.models ?? []).map((m) =>
                  typeof m === 'string'
                    ? { id: m, label: m }
                    : { id: String(m.id ?? ''), label: String(m.label ?? m.id ?? ''), group: m.group }
                ),
              }
            : undefined,
        },
        request
      );
      return applied ? 'ok' : 'stale';
    } catch {
      if (!isAiStatusRequestCurrent(request)) return 'stale';
      if (!opts?.preserveOnError) {
        const failedSnap = resolveReadbackFailureSnapshot(getAiChannelSnapshot(), 'active');
        applyAiSnapshot(
          {
            online: failedSnap.online,
            localVerified: failedSnap.localVerified,
            unconfirmed: failedSnap.unconfirmed,
            connectedAgent: failedSnap.source === 'remote' ? undefined : null,
          },
          request
        );
        if (!(failedSnap.source === 'remote' && failedSnap.online)) {
          setAiRemote((prev) => ({ ...prev, online: false, relayOnline: false }));
        }
      }
      return 'failed';
    } finally {
      if (isAiStatusRequestCurrent(request)) setAiLoaded(true);
    }
  }, [applyAiSnapshot, beginAiStatusRequest, getAiChannelSnapshot, isAiStatusRequestCurrent]);

  useEffect(() => {
    setRevealedToken('');
    setAgentAudit([]);
    setAiLoaded(false);
    setLocalAgentTokenDraft('');
    localProgramOpSeqRef.current += 1;
    localAgentTestSeqRef.current += 1;
    localAgentSaveSeqRef.current += 1;
    aiRefreshSeqRef.current += 1;
    localAgentTestingRef.current = false;
    setLocalProgramBusy(false);
    setLocalProgramError('');
    setLocalAgentTesting(false);
    setLocalAgentSaving(false);
    setAiRefreshing(false);
    void loadAiSettings();
  }, [accountGeneration, actor?.userId, loadAiSettings]);

  const handleLocalProgramAction = useCallback(
    (action: () => Promise<{ completed: true } | { completed: false; error?: string }>) => {
      let activeSession = getAiChannelSession();
      const opSeq = ++localProgramOpSeqRef.current;
      const isOpCurrent = () =>
        localProgramOpSeqRef.current === opSeq && isAiChannelSessionCurrent(activeSession);
      setLocalProgramError('');
      setLocalProgramBusy(true);
      clearAiReceipt();
      void runLocalAgentProgramAction(
        action,
        async () => {
          if (!isOpCurrent()) return 'stale';
          activeSession = markAiConfigChanged();
          const res = await readbackAiChannel({
            affectedSource: 'local',
            expectedSession: activeSession,
          });
          return res.outcome === 'applied' ? ('ok' as const) : res.outcome;
        },
        isOpCurrent
      )
        .then((out) => {
          if (!out.stale && out.error && isOpCurrent()) setLocalProgramError(out.error);
        })
        .finally(() => {
          if (isOpCurrent()) setLocalProgramBusy(false);
        });
    },
    [clearAiReceipt, isAiChannelSessionCurrent, markAiConfigChanged, readbackAiChannel]
  );

  useEffect(() => {
    setStaleInput(String(staleDaysSaved));
  }, [staleDaysSaved]);

  useEffect(() => {
    setNearInput(String(nearDueDaysSaved));
  }, [nearDueDaysSaved]);

  useEffect(() => {
    if (!actor?.userId) return;
    let active = true;
    void apiFetch<{ logs: AuditLogItem[] }>('/api/audit/self?limit=50')
      .then((res) => {
        if (!active) return;
        const rows = (res.logs ?? []).slice(0, 6).map((row) => ({
          ok: Boolean(row.ok),
          action: row.action_name,
          actor: row.actor_id,
          detail: row.summary_zh,
        }));
        if (rows.length > 0) setAgentAudit(rows);
      })
      .catch(() => {
        // audit endpoint is optional for standalone sessions
      });
    return () => {
      active = false;
    };
  }, [actor?.userId]);

  const appendAudit = (action: string, detail: string, ok = true) => {
    setAgentAudit((prev) => [
      { ok, action, actor: actor?.username ?? '我', detail },
      ...prev,
    ].slice(0, 6));
  };

  /* ------------------------------------ settings ------------------------------------ */
  const saveSettingImmediately = async (key: string, value: unknown, label: string) => {
    await runAction('user.settings.update', { key, value }, { toastMessage: `${label}已自动保存` });
  };

  const saveWorkSchedule = async (
    next: ReturnType<typeof normalizeWorkSchedulePrefs>,
    toastMessage: string
  ) => {
    await runAction(
      'user.settings.update',
      { key: 'work_schedule', value: next },
      { toastMessage }
    );
  };

  // Workday patrol prefs (auto-saved immediately on change — Iron Rule 24)
  const savePatrolPrefs = async (
    next: ReturnType<typeof normalizePatrolPrefs>,
    toastMessage: string
  ) => {
    await runAction(
      'user.settings.update',
      { key: 'patrol_prefs', value: next },
      { toastMessage }
    );
  };

  const handlePatrolMorningToggle = (checked: boolean) => {
    void savePatrolPrefs(
      { ...patrolPrefs, morningEnabled: checked },
      '早间巡检设置已自动保存'
    );
  };

  const handlePatrolEodToggle = (checked: boolean) => {
    void savePatrolPrefs({ ...patrolPrefs, eodEnabled: checked }, '下班前巡检设置已自动保存');
  };

  const handlePatrolMorningTimeChange = (value: string) => {
    setPatrolMorningTimeDraft(value);
    if (!value) return;
    void savePatrolPrefs({ ...patrolPrefs, morningTime: value }, '早间巡检时间已自动保存');
  };

  const handlePatrolEodTimeChange = (value: string) => {
    setPatrolEodTimeDraft(value);
    if (!value) return;
    void savePatrolPrefs({ ...patrolPrefs, eodTime: value }, '下班前巡检时间已自动保存');
  };

  const handleWorkStartChange = (value: string) => {
    setWorkStartDraft(value);
    if (!value) return;
    if (timeToMinutesShared(value) >= timeToMinutesShared(workEndDraft)) {
      showToast('工作时段开始时间需早于结束时间', 'error');
      return;
    }
    void saveWorkSchedule({ ...workSchedule, workStart: value }, '已保存工作时段');
  };

  const handleWorkEndChange = (value: string) => {
    setWorkEndDraft(value);
    if (!value) return;
    if (timeToMinutesShared(value) <= timeToMinutesShared(workStartDraft)) {
      showToast('工作时段结束时间需晚于开始时间', 'error');
      return;
    }
    void saveWorkSchedule({ ...workSchedule, workEnd: value }, '已保存工作时段');
  };

  const handleLunchStartChange = (value: string) => {
    setLunchStartDraft(value);
    if (!value) return;
    if (timeToMinutesShared(value) >= timeToMinutesShared(lunchEndDraft)) {
      showToast('午休开始时间需早于结束时间', 'error');
      return;
    }
    void saveWorkSchedule({ ...workSchedule, lunchStart: value }, '已保存午休时段');
  };

  const handleLunchEndChange = (value: string) => {
    setLunchEndDraft(value);
    if (!value) return;
    if (timeToMinutesShared(value) <= timeToMinutesShared(lunchStartDraft)) {
      showToast('午休结束时间需晚于开始时间', 'error');
      return;
    }
    void saveWorkSchedule({ ...workSchedule, lunchEnd: value }, '已保存午休时段');
  };

  const toggleLunchEnabled = (checked: boolean) => {
    void saveWorkSchedule({ ...workSchedule, lunchEnabled: checked }, '已保存午休时段');
  };

  // WP4.1 desktop native light notifications (auto-saved immediately)
  const saveDesktopNotifications = async (
    next: DesktopNotificationPrefs,
    label: string
  ) => {
    await runAction(
      'user.settings.update',
      { key: 'desktop_notifications', value: next },
      { toastMessage: `${label}已自动保存` }
    );
  };

  const handleTestDesktopNotification = async () => {
    if (!isTauriDesktop() || desktopNotifTesting) return;
    setDesktopNotifTesting(true);
    setDesktopNotifTestState(null);
    try {
      const res = await sendDesktopNotificationWithResult(
        '个人工作台 · 通知测试',
        'Windows 桌面通知已就绪，会前提醒与下班总结将通过这里送达。'
      );
      if (res.ok) {
        const text = '已发送测试通知，请查看系统右下角通知中心';
        setDesktopNotifTestState({ ok: true, text });
        showToast(text);
      } else {
        const text = `发送失败：${res.error || '请检查系统通知权限'}`;
        setDesktopNotifTestState({ ok: false, text });
        showToast(text, 'error');
      }
    } finally {
      setDesktopNotifTesting(false);
    }
  };

  // WP4.2 local Agent bridge config (auto-saved, token never echoed back)
  const saveLocalAgentConfig = (
    patch: {
      mode?: LocalAgentMode;
      name?: string;
      endpoint?: string;
      model?: string;
      localToken?: string;
      clearLocalToken?: boolean;
    },
    toastMessage = '本机 Agent 设置已自动保存',
    opts?: { fromTest?: boolean }
  ): Promise<boolean> => {
    const value = buildLocalAgentSavePayload({
      mode: patch.mode ?? localAgentMode,
      name: patch.name ?? localAgentName,
      endpoint: patch.endpoint ?? localAgentEndpoint,
      model: patch.model ?? localAgentModel,
      localToken: patch.localToken,
      clearLocalToken: patch.clearLocalToken,
    });

    if (!opts?.fromTest) {
      localAgentTestSeqRef.current += 1;
      localAgentTestingRef.current = false;
      setLocalAgentTesting(false);
      localProgramOpSeqRef.current += 1;
      setLocalProgramBusy(false);
    }
    const saveSession = markAiConfigChanged();
    const saveSeq = ++localAgentSaveSeqRef.current;
    const isSaveAccountCurrent = () => {
      const cur = getAccountSession();
      return cur.generation === saveSession.generation && cur.userId === saveSession.userId;
    };
    const isLatestSave = () => isSaveAccountCurrent() && localAgentSaveSeqRef.current === saveSeq;
    const task = localAgentSaveChainRef.current
      .catch(() => undefined)
      .then(async (): Promise<boolean> => {
        if (!isSaveAccountCurrent()) return false;
        setLocalAgentSaving(true);
        try {
          await runAction(
            'user.settings.update',
            { key: 'local_agent_config', value },
            { toastMessage }
          );
          if (!isLatestSave()) return false;
          if (!opts?.fromTest) {
            const readback = await readbackAiChannel({
              affectedSource: 'local',
              expectedSession: saveSession,
            });
            if (!isLatestSave() || readback.outcome === 'stale') return false;
          }
          if (patch.localToken !== undefined || patch.clearLocalToken) {
            await loadAiSettings({ preserveOnError: true });
            if (!isLatestSave()) return false;
          }
          if (patch.localToken !== undefined) {
            setLocalAgentTokenDraft('');
            setLocalAgentHasToken(true);
          }
          if (patch.clearLocalToken) {
            setLocalAgentTokenDraft('');
            setLocalAgentHasToken(false);
          }
          return true;
        } catch {
          // runAction already surfaced the error toast
          return false;
        } finally {
          if (isLatestSave()) setLocalAgentSaving(false);
        }
      });
    localAgentSaveChainRef.current = task.then(() => undefined);
    return task;
  };

  const handleLocalAgentModeChange = (next: LocalAgentMode) => {
    setLocalAgentMode(next);
    void saveLocalAgentConfig({ mode: next }, '本机 Agent 接入方式已自动保存');
  };

  const handleLocalAgentTokenBlur = () => {
    const next = localAgentTokenDraft.trim();
    if (!next) return;
    void saveLocalAgentConfig({ localToken: next }, '本地网关令牌已保存');
  };

  const handleTestLocalAgent = async () => {
    if (localAgentTestingRef.current || localAgentTesting) return;
    const startAccount = getAccountSession();
    const isAccountCurrent = () => {
      const cur = getAccountSession();
      return cur.generation === startAccount.generation && cur.userId === startAccount.userId;
    };
    let activeSession: AiChannelSession | null = null;
    const testSeq = ++localAgentTestSeqRef.current;
    const isTestCurrent = () =>
      isAccountCurrent() &&
      localAgentTestSeqRef.current === testSeq &&
      (activeSession === null || isAiChannelSessionCurrent(activeSession));

    localAgentTestingRef.current = true;
    setLocalAgentTesting(true);
    clearAiReceipt();
    try {
      const tokenDraft = localAgentTokenDraft.trim();
      const nextName = localAgentName.trim();
      const nextEndpoint = localAgentEndpoint.trim();
      const nextModel = localAgentModel.trim();
      const needsSave =
        localAgentMode !== publicLocalAgent.mode ||
        nextName !== (publicLocalAgent.name || '') ||
        nextEndpoint !== (publicLocalAgent.endpoint || '') ||
        nextModel !== (publicLocalAgent.model || '') ||
        Boolean(tokenDraft);
      // Save BEFORE testing so notifyLocalConfigChanged runs before recordVerification,
      // keeping the fresh verification state intact and syncing real online status.
      if (needsSave) {
        const saved = await saveLocalAgentConfig(
          {
            mode: localAgentMode,
            name: nextName,
            endpoint: nextEndpoint,
            model: nextModel,
            ...(tokenDraft ? { localToken: tokenDraft } : {}),
          },
          '本机 Agent 配置已自动保存',
          { fromTest: true }
        );
        if (!isTestCurrent()) return;
        if (!saved) {
          commitAiReceipt(
            { kind: 'local-test', ok: false, text: '保存配置失败，请检查地址或权限后重试' },
            getAiChannelSession()
          );
          return;
        }
      } else {
        await localAgentSaveChainRef.current.catch(() => undefined);
        if (!isTestCurrent()) return;
      }
      activeSession = getAiChannelSession();
      const body = buildLocalAgentTestPayload({
        mode: localAgentMode,
        name: nextName,
        endpoint: nextEndpoint,
        model: nextModel,
        localTokenDraft: '',
      });
      let testOk = true;
      let testError = '';
      let latencyMs = 0;
      try {
        const res = await apiFetch<{
          ok?: boolean;
          latencyMs?: number;
          error?: string;
        }>('/api/settings/local-agent/test', { method: 'POST', body });
        if (res.ok === false) {
          testOk = false;
          testError = res.error || '连接失败';
        } else if (typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)) {
          latencyMs = Math.max(0, Math.round(res.latencyMs));
        }
      } catch (err) {
        testOk = false;
        testError = err instanceof Error && err.message ? err.message : '连接失败，请稍后重试';
      }
      if (!isTestCurrent()) return;
      const readback = await readbackAiChannel({
        affectedSource: 'local',
        expectedSession: activeSession,
      });
      if (!isTestCurrent() || readback.outcome === 'stale') return;
      const resolution = resolveLocalAgentTestResolution({
        sessionCurrent: isTestCurrent(),
        testOk,
        testError,
        refreshResult: readback.outcome,
        channel: readback.channel,
        latencyMs,
      });
      if (resolution.kind === 'result') {
        commitAiReceipt(
          { kind: 'local-test', ok: resolution.ok, text: resolution.text },
          activeSession
        );
      }
    } catch (err) {
      if (isTestCurrent()) {
        commitAiReceipt(
          {
            kind: 'local-test',
            ok: false,
            text: err instanceof Error ? err.message : '连接失败，请稍后重试',
          },
          activeSession ?? getAiChannelSession()
        );
      }
    } finally {
      if (isTestCurrent()) {
        localAgentTestingRef.current = false;
        setLocalAgentTesting(false);
      }
    }
  };

  const handleOpenAssistantTestChat = () => {
    setAssistantDraftPrefill(ASSISTANT_TEST_QUESTION);
    setAssistantOpen(true);
  };

  // WP4.2 local passcode lock (standalone desktop only)
  const resetStandaloneLockForm = () => {
    setLockFormOp(null);
    setLockCurPwd('');
    setLockNewPwd('');
    setLockConfirmPwd('');
    setLockError('');
  };

  const openStandaloneLockForm = (op: StandaloneLockOp) => {
    if (standaloneLockIssue) return;
    setLockFormOp(op);
    setLockCurPwd('');
    setLockNewPwd('');
    setLockConfirmPwd('');
    setLockError('');
  };

  useEffect(() => {
    if (standaloneLockIssue) resetStandaloneLockForm();
  }, [standaloneLockIssue]);

  const handleSubmitStandaloneLock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lockFormOp || lockBusy || standaloneLockIssue) return;
    const built = buildStandaloneLockPayload({
      op: lockFormOp,
      currentPassword: lockCurPwd,
      newPassword: lockNewPwd,
      confirmPassword: lockConfirmPwd,
    });
    if (!built.ok) {
      setLockError(built.error);
      return;
    }
    setLockBusy(true);
    setLockError('');
    try {
      // Establish a local session cookie first when currently passwordless via handshake,
      // because POST /api/auth/standalone-lock requires a bound owner session + CSRF token.
      if (actor?.authType === 'standalone') {
        const boot = await apiFetch<{ csrfToken?: string }>('/api/auth/standalone-bootstrap', {
          method: 'POST',
        });
        if (boot.csrfToken) setCsrfToken(boot.csrfToken);
      }
      const res = await apiFetch<{
        ok: true;
        enabled: boolean;
        configured: boolean;
        csrfToken?: string;
      }>('/api/auth/standalone-lock', {
        method: 'POST',
        body: built.body,
      });
      const outcome = await finalizeStandaloneLockCommit(lockFormOp, res, {
        applyCsrf: setCsrfToken,
        applyLockState: applyStandaloneLockState,
        resetForm: resetStandaloneLockForm,
        refreshMode: () => refreshAuthMode({ rethrow: true }),
        refreshSettings: () => refreshSlice('settings'),
        refreshActor: () => refreshActor({ rethrow: true }),
      });
      showToast(outcome.message, outcome.partialRefreshFailed ? 'warning' : 'success');
    } catch (err) {
      const issue = extractStandaloneLockIssue(err);
      if (issue) {
        setStandaloneLockIssue(issue);
        resetStandaloneLockForm();
      } else {
        setLockError(formatStandaloneLockError(err));
      }
    } finally {
      setLockBusy(false);
    }
  };

  const saveLearning = async (
    patch: { duration?: string; explore?: string },
    label: string
  ) => {
    const durationKey =
      LEARNING_DURATION_CANONICAL[patch.duration ?? learningDuration] ?? learningDuration;
    const minutes = LEARNING_DURATION_MINUTES[durationKey] ?? '6–10';
    const exploreLabel = LEARNING_EXPLORE_LABELS[patch.explore ?? learningExplore] ?? '混合';
    const exploreSlug = LEARNING_EXPLORE_SLUGS[exploreLabel] ?? 'mixed';
    await saveSettingImmediately(
      'learning',
      {
        ...learningRaw,
        duration: minutes,
        minutes,
        explore: exploreLabel,
        exploreKey: exploreSlug,
      },
      label
    );
  };

  const saveReminderField = async (field: 'staleDays' | 'nearDueDays', value: number) => {
    const saved = field === 'staleDays' ? staleDaysSaved : nearDueDaysSaved;
    if (value === saved) return;
    const { sentinel: _ignoredSentinel, ...rest } = reminders as Record<string, unknown>;
    await saveSettingImmediately(
      'reminders',
      { ...rest, [field]: value },
      field === 'staleDays' ? '项目停滞提醒天数' : '临期无待办提醒天数'
    );
  };

  const allowTaskAdjust = todayPolicy.allowTaskAdjust !== false;
  const allowGapCreateTask = todayPolicy.allowGapCreateTask !== false;
  const allowAutoSchedule = todayPolicy.allowAutoSchedule === true;

  const toggleTodayPolicy = async (
    field: 'allowTaskAdjust' | 'allowGapCreateTask' | 'allowAutoSchedule',
    checked: boolean
  ) => {
    await saveSettingImmediately(
      'todayPolicy',
      {
        allowTaskAdjust,
        allowGapCreateTask,
        allowAutoSchedule,
        ...todayPolicy,
        [field]: checked,
      },
      '今日建议策略'
    );
  };

  const [activeSection, setActiveSection] = useState<SettingsSectionId>('ai');
  const [desktopWidgetVisible, setDesktopWidgetVisible] = useState<boolean>(() => loadDesktopWidgetVisible());
  const [desktopCloseBehavior, setDesktopCloseBehavior] = useState<DesktopCloseBehavior>(() => loadDesktopCloseBehavior());
  const newsAutoTranslateEn = settings.newsAutoTranslateEn === true;

  const toggleNewsAutoTranslateEn = async (checked: boolean) => {
    await saveSettingImmediately('newsAutoTranslateEn', checked, '英文新闻自动翻译');
  };

  const handleToggleDesktopWidgetVisible = async (checked: boolean) => {
    setDesktopWidgetVisible(checked);
    const res = await saveDesktopWidgetVisible(checked);
    showToast(res.ok ? (checked ? '已开启桌面悬浮窗' : '已关闭桌面悬浮窗') : res.error || '悬浮窗状态保存失败', res.ok ? 'success' : 'error');
  };

  const handleChangeDesktopCloseBehavior = async (next: DesktopCloseBehavior) => {
    setDesktopCloseBehavior(next);
    const res = await saveDesktopCloseBehavior(next);
    const label = next === 'exit' ? '完全退出' : next === 'tray' ? '最小化到系统托盘' : '每次关闭询问';
    showToast(res.ok ? `已设置关闭主窗口时：${label}` : res.error || '关闭窗口偏好保存失败', res.ok ? 'success' : 'error');
  };

  const scrollToSettingsSection = (id: SettingsSectionId) => {
    setActiveSection(id);
    if (typeof document !== 'undefined') document.getElementById(`settings-group-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  /* ------------------------------- modules & AI caps ------------------------------- */
  const settingsLoaded = Object.keys(settings).length > 0;
  const moduleOn = (key: ModuleKey): boolean =>
    resolveModuleEnabled(actor, key, { settingsLoaded });

  const toggleModule = async (key: ModuleKey, checked: boolean, title: string) => {
    const session = getAccountSession();
    const isSessionCurrent = () => {
      const current = getAccountSession();
      return current.generation === session.generation && current.userId === session.userId;
    };
    const saved = await saveModuleToggle(key, checked, modulesPref, {
      savePreference: async (next) => {
        await runAction('user.settings.update', { key: 'modules', value: next }, { silent: true });
      },
      savePolicy: async () => {
        await runAction(
          'user.policy.update_self',
          { moduleFlags: { [key]: checked } },
          { silent: true }
        );
      },
      restorePreference: async (previous) => {
        if (!isSessionCurrent()) return;
        await runAction(
          'user.settings.update',
          { key: 'modules', value: previous },
          { silent: true }
        );
      },
      refreshActor: async () => {
        await refreshActor({ rethrow: true });
      },
      readEffective: async () => {
        const me = await apiFetch<{ actor?: Actor }>('/api/auth/me');
        return resolveModuleEnabled(me.actor, key);
      },
      isSessionCurrent,
      onError: (failure) => {
        showToast(formatModuleToggleFailure(failure), 'error');
      },
    });
    if (saved) showToast(`「${title}」模块已自动保存`);
  };

  const appsNavOn = moduleOn('apps') && settings.showAppsNav !== false;

  const toggleAppsNav = async (checked: boolean) => {
    await toggleModule('apps', checked, '应用导航');
    await runAction('user.settings.update', { key: 'showAppsNav', value: checked }, { silent: true }).catch(
      () => undefined
    );
  };

  const aiPolicy = actor?.aiPolicy;
  const hostMemoryOn = policyOverride.hostMemory ?? Boolean(aiPolicy?.hostMemory);
  const hostDocsOn = policyOverride.hostDocs ?? Boolean(aiPolicy?.hostDocs);
  const directWriteOn =
    policyOverride.directWrite ?? Boolean(aiPolicy?.directWrite || plugins.agentDirectWrite);

  const aiOnline = aiConnection.online;
  const aiUnconfirmed = aiConnection.unconfirmed;
  const aiConfigured = Boolean(aiConnection.channel.configured);
  const aiAgentDisplayName = aiConnection.channel.agentDisplayName?.trim() || '个人 Agent';
  const savedLocalTest = localAgentTestFeedbackRef.current;
  const localAgentTestResult = aiConnection.receipt
    ? { ok: aiConnection.receipt.ok, text: aiConnection.receipt.text }
    : savedLocalTest && savedLocalTest.fingerprint === localAgentFingerprint && isAiChannelSessionCurrent(savedLocalTest.session)
      ? { ok: savedLocalTest.ok, text: savedLocalTest.text }
      : null;

  const resolveCapabilityUi = (
    key: 'memory' | 'hostDocs',
    fallbackEligible: boolean,
    fallbackEnabled: boolean
  ): {
    state: 'unconnected' | 'unsupported' | 'restricted' | 'disabled_by_user' | 'effective';
    checked: boolean;
    disabled: boolean;
    statusText: string;
    detailText: string;
  } => {
    const f = aiRemote.features?.[key];
    if (!f) {
      if (!aiConfigured) {
        return {
          state: 'unconnected',
          checked: false,
          disabled: true,
          statusText: '未连接',
          detailText: '通道尚未连接，连接后可核验该能力。',
        };
      }
      if (!aiOnline) {
        return {
          state: 'unconnected',
          checked: false,
          disabled: true,
          statusText: aiUnconfirmed ? '待确认' : '待验证',
          detailText: aiUnconfirmed ? '连接状态待确认，请重新检测。' : '本机配置尚未通过连通性测试。',
        };
      }
      return {
        state: 'unsupported',
        checked: false,
        disabled: true,
        statusText: '未支持',
        detailText: '当前连接的通道未申报此项能力。',
      };
    }
    if (!aiOnline || f.reason === 'offline' || f.reason === 'not_configured') {
      return {
        state: 'unconnected',
        checked: false,
        disabled: true,
        statusText: aiUnconfirmed ? '待确认' : aiConfigured && !aiOnline ? '待验证' : '未连接',
        detailText: aiUnconfirmed
          ? '连接状态待确认，请重新检测后重试。'
          : aiConfigured && !aiOnline
            ? '配置已保存，完成一次连通性验证后可用。'
            : '当前无在线通道，能力已关闭。',
      };
    }
    if (!f.supported || f.reason === 'protocol_unsupported' || f.reason === 'agent_unsupported') {
      return {
        state: 'unsupported',
        checked: false,
        disabled: true,
        statusText: f.reason === 'protocol_unsupported' ? '需升级' : '未支持',
        detailText:
          f.reason === 'protocol_unsupported'
            ? '通道协议过旧，升级后可用。'
            : '当前 Agent 未声明此能力。',
      };
    }
    if (!f.eligible || !fallbackEligible) {
      return {
        state: 'restricted',
        checked: false,
        disabled: true,
        statusText: '账号受限',
        detailText:
          f.reason === 'not_owner'
            ? '仅绑定机主账号可使用此宿主能力。'
            : f.reason === 'restricted_token'
              ? '当前受限凭据无权使用此能力。'
              : '当前账号无此权限。',
      };
    }
    if (!f.effective && (!f.enabled || !fallbackEnabled)) {
      return {
        state: 'disabled_by_user',
        checked: false,
        disabled: false,
        statusText: '已关闭',
        detailText: '通道已就绪，开启后即可生效。',
      };
    }
    return {
      state: 'effective',
      checked: true,
      disabled: false,
      statusText: '已开启',
      detailText: '已生效。',
    };
  };

  const memoryUi = resolveCapabilityUi('memory', canHostMemory, hostMemoryOn);
  const docsUi = resolveCapabilityUi('hostDocs', canHostDocs, hostDocsOn);

  const toggleAiPolicy = async (field: 'hostMemory' | 'hostDocs', checked: boolean, title: string) => {
    const ui = field === 'hostMemory' ? memoryUi : docsUi;
    if (!actor || ui.disabled) return;
    try {
      await runAction(
        'user.policy.update_self',
        { aiPolicy: { [field]: checked } },
        { toastMessage: `${title}已自动保存` }
      );
      setPolicyOverride((p) => ({ ...p, [field]: checked }));
      await loadAiSettings();
    } catch {
      // runAction already toasted the error
    }
  };

  const toggleDirectWrite = async (checked: boolean) => {
    if (!actor || !canDirectWrite) return;
    await saveSettingImmediately(
      'plugins',
      { ...plugins, agentDirectWrite: checked },
      '外部助手直写设置'
    );
    await runAction(
      'user.policy.update_self',
      { aiPolicy: { directWrite: checked } },
      { silent: true }
    ).catch(() => undefined);
    setPolicyOverride((p) => ({ ...p, directWrite: checked }));
    appendAudit('agent.direct_write', checked ? '已允许直接修改数据' : '已切换为仅建议');
  };

  /* ----------------------------------- AI slots ----------------------------------- */
  const aiSlotsCtrlRef = useRef<ReturnType<typeof createAiSlotsQueueController> | null>(null);
  if (!aiSlotsCtrlRef.current) {
    aiSlotsCtrlRef.current = createAiSlotsQueueController();
  }
  const slotCfg = (slot: SlotId): SlotCfg => {
    const saved = { ...aiSlotsPref[slot], ...aiSlotsCtrlRef.current!.getLatest()[slot] };
    const overrideModel =
      slot === 'chat' ? aiRemote.overrides?.chatModel : aiRemote.overrides?.newsModel;
    const overrideReasoning =
      slot === 'chat' ? aiRemote.overrides?.chatReasoning : aiRemote.overrides?.newsReasoning;
    return {
      model: saved?.model ?? overrideModel ?? '',
      reasoning: saved?.reasoning ?? overrideReasoning ?? '',
    };
  };

  const slotSource = (slot: SlotId): 'web' | 'server' | 'default' => {
    const modelSrc = aiRemote.sources?.[`${slot}Model`];
    const reasoningSrc = aiRemote.sources?.[`${slot}Reasoning`];
    if (modelSrc === 'web' || reasoningSrc === 'web') return 'web';
    if (modelSrc === 'server' || reasoningSrc === 'server') return 'server';
    if (modelSrc || reasoningSrc) return 'default';
    const saved = aiSlotsPref[slot];
    if (saved && ((saved.model ?? '') !== '' || (saved.reasoning ?? '') !== '')) return 'web';
    return 'default';
  };

  const enqueueSlotOp = (op: () => Promise<void>): Promise<void> =>
    aiSlotsCtrlRef.current!.enqueue(op);

  const saveSlot = async (slot: SlotId, patch: Partial<SlotCfg>, toastMessage?: string) => {
    markAiConfigChanged();
    setTestResult((r) => ({ ...r, [slot]: undefined }));
    // Merge against the latest local slot state (not the possibly stale store snapshot) so
    // rapidly changing model + reasoning never clobbers the earlier field.
    const { version: opVersion, next, nextSlots } = aiSlotsCtrlRef.current!.mergeForSave(
      slot,
      patch,
      aiSlotsPref,
      slotCfg
    );
    return enqueueSlotOp(async () => {
      if (toastMessage) {
        await runAction(
          'user.settings.update',
          { key: 'aiSlots', value: nextSlots },
          { toastMessage }
        );
      } else {
        await saveSettingImmediately(
          'aiSlots',
          nextSlots,
          slot === 'chat' ? '助手对话模型' : '新闻概述模型'
        );
      }
      setTestResult((r) => ({ ...r, [slot]: undefined }));
      if (slot === 'chat') {
        // Mirror to the legacy key consumed by the assistant panel.
        await runAction(
          'user.settings.update',
          { key: 'model', value: { ...modelPref, defaultId: next.model, reasoning: next.reasoning } },
          { silent: true }
        ).catch(() => undefined);
      }
      // Refresh remote AI settings so source/summary state stays aligned.
      await loadAiSettings();
      aiSlotsCtrlRef.current!.reconcileAfterSave(opVersion);
    });
  };

  const resetSlot = async (slot: SlotId) => {
    await saveSlot(
      slot,
      { model: '', reasoning: '' },
      slot === 'chat' ? '已恢复日常助手默认设置' : '已恢复新闻整理默认设置'
    );
  };

  const resetAllSlots = async () => {
    markAiConfigChanged();
    const { version: opVersion, emptySlots } = aiSlotsCtrlRef.current!.markReset();
    return enqueueSlotOp(async () => {
      await runAction(
        'user.settings.update',
        { key: 'aiSlots', value: emptySlots },
        { toastMessage: '已恢复全部默认设置' }
      );
      await runAction(
        'user.settings.update',
        { key: 'model', value: { ...modelPref, defaultId: '', reasoning: '' } },
        { silent: true }
      ).catch(() => undefined);
      setTestResult({});
      await loadAiSettings();
      // Only clear optimistic ref if no newer saveSlot/resetAllSlots was queued meanwhile.
      aiSlotsCtrlRef.current!.reconcileAfterReset(opVersion);
    });
  };

  const handleTestSlot = async (slot: SlotId) => {
    const cfg = slotCfg(slot);
    setTesting((t) => ({ ...t, [slot]: true }));
    setTestResult((r) => ({ ...r, [slot]: undefined }));
    try {
      const res = await apiFetch<{
        ok?: boolean;
        latencyMs?: number;
        latency?: number;
        error?: string;
      }>('/api/settings/ai/test', {
        method: 'POST',
        body: { slot, model: cfg.model, reasoning: cfg.reasoning },
      });
      const latency = res.latencyMs ?? res.latency;
      if (res.ok === false) {
        setTestResult((r) => ({
          ...r,
          [slot]: { ok: false, text: `测试未通过：${res.error ?? '请稍后重试'}` },
        }));
      } else {
        let latencyText = '';
        if (typeof latency === 'number') {
          latencyText =
            latency < 1000
              ? `${Math.max(0, Math.round(latency))} 毫秒`
              : `${(latency / 1000).toFixed(1)} 秒`;
        }
        setTestResult((r) => ({
          ...r,
          [slot]: { ok: true, text: latencyText ? `响应正常（${latencyText}）` : '响应正常' },
        }));
        // Model connectivity test succeeded against the real channel; refresh authoritative status
        // immediately so the assistant header cannot remain stale offline/unverified.
        void readbackAiChannel({ affectedSource: 'active' });
      }
    } catch (err) {
      setTestResult((r) => ({
        ...r,
        [slot]: {
          ok: false,
          text: `测试未通过：${err instanceof Error ? err.message : '请稍后重试'}`,
        },
      }));
    } finally {
      setTesting((t) => ({ ...t, [slot]: false }));
    }
  };

  const handleRefreshStatus = async () => {
    const session = getAiChannelSession();
    const refreshSeq = ++aiRefreshSeqRef.current;
    const isRefreshCurrent = () =>
      aiRefreshSeqRef.current === refreshSeq && isAiChannelSessionCurrent(session);
    setAiRefreshing(true);
    try {
      const readback = await readbackAiChannel({
        affectedSource: 'active',
        expectedSession: session,
      });
      await loadAiSettings({ preserveOnError: true });
      if (!isRefreshCurrent()) return;
      if (readback.outcome === 'applied') showToast('状态已刷新');
      else if (readback.outcome === 'failed') showToast('状态刷新失败，当前状态待确认', 'error');
    } finally {
      if (isRefreshCurrent()) setAiRefreshing(false);
    }
  };

  const newsStats = aiRemote.newsStats ?? aiRemote.stats;
  const promptOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const promptToken = '<YOUR_TOKEN>';
  const agentPrompt = buildAgentConnectPrompt(
    promptOrigin,
    promptMode,
    promptToken,
    promptClient
  );
  const handleCopyAgentPrompt = async () => {
    const ok = await copyTextToClipboard(agentPrompt);
    if (ok) {
      showToast('已复制 Agent 接入提示词');
    } else {
      showToast('复制失败，请手动选中提示词后复制', 'error');
    }
  };
  const handleDownloadSkillBundle = async () => {
    if (downloadSkillBusy) return;
    setDownloadSkillBusy(true);
    try {
      const headers: Record<string, string> = {
        Accept: 'application/zip, application/json',
      };
      const downloadUrl = resolveApiTargetUrl('/api/agent/skill-bundle?format=zip');
      if (!downloadUrl) {
        throw new Error('侧车地址缺失，已停止下载请求');
      }
      Object.assign(headers, getStandaloneHandshakeHeaders(downloadUrl));
      const res = await fetch(downloadUrl, {
        headers,
        credentials: 'same-origin',
      });
      if (!res.ok) {
        let msg = `下载失败 (${res.status})`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) msg = data.error;
        } catch {
          // fall back to the HTTP status message
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'agent-workbench-skill-v3.zip';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast('已开始下载 Skill 插件包');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Skill 插件包下载失败', 'error');
    } finally {
      setDownloadSkillBusy(false);
    }
  };
  const effectiveChatModel = aiRemote.effective?.chatModel || (aiLoaded ? '未设置' : '加载中…');
  const effectiveChatReasoning = aiRemote.effective?.chatReasoning
    ? reasoningLabel(aiRemote.effective.chatReasoning)
    : '默认';
  const effectiveNewsModel = aiRemote.effective?.newsModel || (aiLoaded ? '未设置' : '加载中…');
  const effectiveNewsReasoning = aiRemote.effective?.newsReasoning
    ? reasoningLabel(aiRemote.effective.newsReasoning)
    : '默认';
  const catalogModels = aiRemote.catalog?.models ?? models;
  const catalogCount = aiLoaded ? String(catalogModels.length) : '—';
  const queueValue = (keys: string[]): string => {
    if (!newsStats) return '—';
    return String(Math.max(0, Math.round(statOf(newsStats, keys))));
  };

  const modelEntriesFor = (slot: SlotId): Array<{ id: string; label: string; group: string }> => {
    const remoteModels = aiRemote.catalog?.models;
    const raw: Array<{ id?: string; label?: string; group?: string } | string> =
      Array.isArray(remoteModels) && remoteModels.length > 0 ? remoteModels : models;
    const list: Array<{ id: string; label: string; group: string }> = [];
    const seen = new Set<string>();
    for (const item of raw) {
      let id = '';
      let label = '';
      let group = '';
      if (typeof item === 'string') {
        id = item.trim();
        label = id;
      } else if (item && typeof item.id === 'string') {
        id = item.id.trim();
        label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
        group = typeof item.group === 'string' ? item.group.trim() : '';
      }
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push({ id, label, group });
    }
    const extras = [
      slotCfg(slot).model,
      slot === 'chat' ? aiRemote.effective?.chatModel : aiRemote.effective?.newsModel,
      slot === 'chat' ? aiRemote.defaults?.chatModel : aiRemote.defaults?.newsModel,
      slot === 'chat' ? defaultModel : '',
    ];
    for (const rawValue of extras) {
      if (typeof rawValue !== 'string') continue;
      const id = rawValue.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push({ id, label: id, group: '当前可用' });
    }
    return list;
  };

  /* ----------------------------------- tokens ----------------------------------- */
  const activeTokens = tokens.filter((t) => !t.revokedAt);
  const primaryToken = activeTokens[0] ?? null;

  const handleRotateToken = async () => {
    if (tokenBusy) return;
    setTokenBusy(true);
    try {
      const previous = activeTokens;
      const scopes =
        previous[0]?.scopes && previous[0].scopes.length > 0
          ? Array.from(new Set([...previous[0].scopes, 'widget:rw']))
          : ['agent:read', 'agent:apply', 'widget:rw'];
      const name = previous[0]?.name || '个人 Agent 密钥';
      const rotating = previous.length > 0;
      const tokenSession = getAccountSession();
      const res = await runAction<{ token: { plainToken: string } }>(
        'user.token.create',
        { name, scopes, allowDirectWrite: directWriteOn },
        { toastMessage: rotating ? '已重新生成访问密钥' : '已签发新访问密钥' }
      );
      const afterCreate = getAccountSession();
      if (afterCreate.generation !== tokenSession.generation || afterCreate.userId !== tokenSession.userId) {
        return;
      }
      let failedPrevRevokes = 0;
      for (const t of previous) {
        const beforeItem = getAccountSession();
        if (beforeItem.generation !== tokenSession.generation || beforeItem.userId !== tokenSession.userId) {
          return;
        }
        try {
          await runAction('user.token.revoke', { tokenId: t.id }, { silent: true });
        } catch {
          failedPrevRevokes += 1;
        }
      }
      const afterRevoke = getAccountSession();
      if (afterRevoke.generation !== tokenSession.generation || afterRevoke.userId !== tokenSession.userId) {
        return;
      }
      setRevealedToken(res.data.token.plainToken);
      let refreshFailed = false;
      try {
        await refreshSlice('tokens');
      } catch {
        refreshFailed = true;
      }
      const afterRefresh = getAccountSession();
      if (afterRefresh.generation !== tokenSession.generation || afterRefresh.userId !== tokenSession.userId) {
        return;
      }
      if (failedPrevRevokes > 0) {
        showToast(
          `新密钥已生成，但有 ${failedPrevRevokes} 个旧密钥停用失败，旧密钥可能仍有效${refreshFailed ? '；且密钥列表刷新失败' : ''}`,
          'error'
        );
      } else {
        appendAudit(rotating ? 'user.token.rotate' : 'user.token.create', rotating ? '重新生成访问密钥' : '生成访问密钥');
        if (refreshFailed) {
          showToast('新密钥已生成，但密钥列表刷新失败，请稍后手动刷新核对', 'error');
        }
      }
    } catch {
      // runAction already toasted the error
    } finally {
      setTokenBusy(false);
    }
  };

  const handleRevokeToken = async () => {
    if (tokenBusy || activeTokens.length === 0) return;
    const revokeSession = getAccountSession();
    setTokenBusy(true);
    let failedCount = 0;
    let succeededCount = 0;
    try {
      for (const t of activeTokens) {
        const cur = getAccountSession();
        if (cur.generation !== revokeSession.generation || cur.userId !== revokeSession.userId) return;
        try {
          await runAction('user.token.revoke', { tokenId: t.id }, { silent: true });
          succeededCount += 1;
        } catch {
          failedCount += 1;
        }
      }
      const cur = getAccountSession();
      if (cur.generation !== revokeSession.generation || cur.userId !== revokeSession.userId) return;
      setRevealedToken('');
      let refreshFailed = false;
      try {
        await refreshSlice('tokens');
      } catch {
        refreshFailed = true;
      }
      const afterRefresh = getAccountSession();
      if (afterRefresh.generation !== revokeSession.generation || afterRefresh.userId !== revokeSession.userId) return;
      if (failedCount > 0) {
        showToast(
          `停用访问密钥未完全成功（成功 ${succeededCount}，失败 ${failedCount}），旧密钥可能仍有效${refreshFailed ? '；且密钥列表刷新失败' : ''}`,
          'error'
        );
      } else {
        appendAudit('user.token.revoke', '停用访问密钥');
        if (refreshFailed) {
          showToast('已停用访问密钥，但密钥列表刷新失败，请稍后手动刷新核对', 'error');
        } else {
          showToast('已停用访问密钥');
        }
      }
    } finally {
      setTokenBusy(false);
    }
  };

  const handleCopyToken = async () => {
    try {
      await navigator.clipboard.writeText(revealedToken);
      showToast('已复制到剪贴板');
    } catch {
      showToast('复制失败，请手动选中密钥后复制', 'error');
    }
  };

  const refreshAgent = async () => {
    await refreshSlice('tokens');
    showToast('已刷新外部助手接入状态');
  };

  /* ----------------------------------- export ----------------------------------- */
  const handleExportJson = async () => {
    try {
      const data = await apiFetch<Record<string, unknown>>('/api/agent/export?format=json');
      downloadBlob(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }),
        `workbench-backup-${new Date().toISOString().slice(0, 10)}.json`
      );
      showToast('已导出 JSON 备份文件');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出失败', 'error');
    }
  };

  const handleExportMarkdown = async () => {
    try {
      const exportUrl = resolveApiTargetUrl('/api/workspace/export-markdown');
      if (!exportUrl) {
        throw new Error('侧车地址缺失，已停止导出请求');
      }
      const headers: Record<string, string> = { Accept: 'text/markdown, application/json' };
      Object.assign(headers, getStandaloneHandshakeHeaders(exportUrl));
      const res = await fetch(exportUrl, {
        credentials: 'same-origin',
        headers,
      });
      if (!res.ok) throw new Error(`导出失败 (${res.status})`);
      let text = await res.text();
      if ((res.headers.get('content-type') ?? '').includes('json')) {
        const parsed = JSON.parse(text) as { markdown?: string; bundleMarkdown?: string };
        text = parsed.markdown ?? parsed.bundleMarkdown ?? text;
      }
      downloadBlob(
        new Blob([text], { type: 'text/markdown;charset=utf-8' }),
        `workbench-archive-${new Date().toISOString().slice(0, 10)}.md`
      );
      showToast('已导出 Markdown 汇总');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出失败', 'error');
    }
  };

  const downloadCsvTemplate = (kind: CsvKind) => {
    if (kind === 'projects') {
      downloadBlob(
        new Blob(
          [
            '\uFEFFname,client,owner,type,stage,priority,risk,due,bidDue,progress,nextStep\n示例售前项目,示例客户,我,客户方案交流,方案编制,高,中,2026-12-30,,已完成架构初稿,本周五提交报价\n',
          ],
          { type: 'text/csv;charset=utf-8' }
        ),
        'projects-template.csv'
      );
    } else {
      downloadBlob(
        new Blob(
          [
            '\uFEFFtitle,projectName,module,priority,status,due,waiting,waitingFor,followUp\n确认核心交换机规格,示例售前项目,技术,高,todo,2026-12-25,false,,\n',
          ],
          { type: 'text/csv;charset=utf-8' }
        ),
        'tasks-template.csv'
      );
    }
  };

  /* ----------------------------------- import ----------------------------------- */
  const handlePickFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setImportText(await file.text());
      setImportFileName(file.name);
      setPreview(null);
      if (file.name.toLowerCase().endsWith('.csv')) setImportFormat('csv');
      else if (file.name.toLowerCase().endsWith('.json')) setImportFormat('json');
    } finally {
      e.target.value = '';
    }
  };

  const handlePreviewImport = async () => {
    if (!importText.trim()) {
      showToast('请先选择文件或粘贴要导入的内容', 'error');
      return;
    }
    setPreviewing(true);
    try {
      const body = {
        format: importFormat,
        csvKind: csvType,
        type: csvType,
        kind: csvType,
        rawText: importText,
        content: importText,
        text: importText,
      };
      try {
        let res: Record<string, unknown>;
        try {
          res = await apiFetch<Record<string, unknown>>('/api/workspace/import-preview', {
            method: 'POST',
            body,
          });
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 404)) throw err;
          res = await apiFetch<Record<string, unknown>>('/api/import/preview', {
            method: 'POST',
            body,
          });
        }
        setPreview(normalizePreview(res));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404 && importFormat === 'json') {
          try {
            setPreview(localJsonPreview(importText));
          } catch {
            showToast('JSON 解析失败，请检查文件格式', 'error');
          }
        } else {
          throw err;
        }
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '预览导入失败', 'error');
    } finally {
      setPreviewing(false);
    }
  };

  const handleApplyImport = async () => {
    setApplying(true);
    try {
      const body = {
        format: importFormat,
        csvKind: csvType,
        type: csvType,
        kind: csvType,
        rawText: importText,
        content: importText,
        text: importText,
        strategy,
      };
      try {
        let res: Record<string, unknown>;
        try {
          res = await apiFetch<Record<string, unknown>>('/api/workspace/import-apply', {
            method: 'POST',
            body,
          });
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 404)) throw err;
          res = await apiFetch<Record<string, unknown>>('/api/import/apply', {
            method: 'POST',
            body,
          });
        }
        const im = (res.imported ?? res.counts ?? res) as Record<string, unknown>;
        const hasPerKind =
          im.projects !== undefined || im.tasks !== undefined || im.notes !== undefined || im.events !== undefined;
        if (hasPerKind) {
          const rev = pickNum(res.revision);
          const revPart = rev ? `（版本 v${rev}）` : '';
          showToast(
            `导入完成${revPart}：项目 ${pickNum(im.projects)}、任务 ${pickNum(im.tasks)}、随手记 ${pickNum(
              im.notes
            )}、日程 ${pickNum(im.events)}、文档 ${pickNum(im.documents)}，跳过 ${pickNum(
              im.skipped,
              im.duplicates
            )}。`
          );
        } else {
          const created =
            pickNum(im.created, im.newCount, im.new, im.added) ||
            pickNum(im.projects) + pickNum(im.tasks) + pickNum(im.events) + pickNum(im.notes);
          showToast(
            `导入完成：新增 ${created}，覆盖 ${pickNum(im.updated, im.overwritten)}，跳过 ${pickNum(
              im.skipped,
              im.duplicates
            )}`
          );
        }
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404 && importFormat === 'json')) throw err;
        const res = await apiFetch<{
          imported: { projects: number; tasks: number; events: number; notes: number; skipped: number };
        }>('/api/workspace/import-json', { method: 'POST', body: JSON.parse(importText) });
        const im = res.imported;
        showToast(
          `导入完成：项目 ${im.projects} / 任务 ${im.tasks} / 日程 ${im.events} / 笔记 ${im.notes}（跳过已存在 ${im.skipped}）`
        );
      }
      await refreshAll();
      setPreview(null);
      setImportText('');
      setImportFileName('');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导入失败，请检查内容格式', 'error');
    } finally {
      setApplying(false);
    }
  };

  /* ----------------------------------- account ----------------------------------- */
  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!curPwd || newPwd.length < 6) {
      showToast('请输入当前密码与至少 6 位新密码', 'error');
      return;
    }
    setChangingPwd(true);
    try {
      await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: { currentPassword: curPwd, newPassword: newPwd },
      });
      setCurPwd('');
      setNewPwd('');
      showToast('登录password已更新');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '修改password失败', 'error');
    } finally {
      setChangingPwd(false);
    }
  };

  const handleSyncIcal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!icalText.trim()) return;
    setSyncingIcal(true);
    try {
      const res = await apiFetch<{ imported: number; deduped: number }>('/api/workspace/sync-ical', {
        method: 'POST',
        body: { icalText: icalText.trim() },
      });
      setIcalText('');
      await refreshAll();
      showToast(`已导入 ${res.imported} 条外部只读日程（自动去重 ${res.deduped} 条）`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '同步失败', 'error');
    } finally {
      setSyncingIcal(false);
    }
  };

  /* ----------------------------------- render: AI slot ----------------------------------- */
  const renderSlotCard = (slot: SlotId, title: string) => {
    const cfg = slotCfg(slot);
    const res = testResult[slot];
    const source = slotSource(slot);
    const sourceLabel = source === 'web' ? '已自定义' : '默认配置';
    const defaultModelText =
      slot === 'chat'
        ? aiRemote.defaults?.chatModel || defaultModel || aiRemote.effective?.chatModel || (aiLoaded ? '未设置' : '加载中…')
        : aiRemote.defaults?.newsModel || aiRemote.effective?.newsModel || (aiLoaded ? '未设置' : '加载中…');
    const newsDefaultReasoning = aiRemote.defaults?.newsReasoning || aiRemote.effective?.newsReasoning || '';
    const defaultReasoningLabel = slot === 'chat' ? '默认' : `默认（${reasoningLabel(newsDefaultReasoning)}）`;

    const entries = modelEntriesFor(slot);
    const groups = new Map<string, Array<{ id: string; label: string; group: string }>>();
    for (const entry of entries) {
      const key = entry.group || '可选模型';
      const bucket = groups.get(key);
      if (bucket) bucket.push(entry);
      else groups.set(key, [entry]);
    }

    return (
      <section className="settings-slot" data-settings-slot={slot} key={slot}>
        <div className="settings-slot-head">
          <div className="settings-slot-title">
            <h3>{title}</h3>
          </div>
          <span
            className="badge settings-source-badge"
            data-settings-source={source}
          >
            {sourceLabel}
          </span>
        </div>
        <label className="settings-field">
          <span className="settings-field-label">模型</span>
          <select
            aria-label={`${title}模型`}
            value={cfg.model}
            onChange={(e) => void saveSlot(slot, { model: e.target.value })}
          >
            <option value="">使用默认（{defaultModelText}）</option>
            {Array.from(groups.entries()).map(([group, items]) => (
              <optgroup key={group} label={group}>
                {items.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label && entry.label !== entry.id
                      ? `${entry.label}（${entry.id}）`
                      : entry.id}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label className="settings-field">
          <span className="settings-field-label">思考深度</span>
          <select
            aria-label={`${title}思考深度`}
            value={cfg.reasoning}
            onChange={(e) => void saveSlot(slot, { reasoning: e.target.value })}
          >
            <option value="">{defaultReasoningLabel}</option>
            {REASONING_SELECT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <div className="settings-slot-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={testing[slot]}
            onClick={() => void handleTestSlot(slot)}
          >
            {testing[slot] ? '测试中…' : '测试一下'}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => void resetSlot(slot)}
          >
            恢复默认
          </button>
        </div>
        <div
          className={`settings-test-status${
            testing[slot] ? ' is-pending' : res ? (res.ok ? ' is-success' : ' is-error') : ''
          }`}
          role="status"
        >
          {testing[slot] ? '正在测试连接…' : res ? res.text : ''}
        </div>
      </section>
    );
  };

  return (
    <div className="settings-page">
      <div className="settings-group-nav-wrap">
        <nav className="settings-group-nav" aria-label="设置分区导航">
          {SETTINGS_SECTIONS.map((sec) => (
            <button
              key={sec.id}
              type="button"
              className={`settings-group-nav-btn${activeSection === sec.id ? ' is-active' : ''}`}
              aria-current={activeSection === sec.id ? 'true' : undefined}
              onClick={() => scrollToSettingsSection(sec.id)}
            >
              {sec.label}
            </button>
          ))}
        </nav>
      </div>

      {/* 1. AI 助手与模型 */}
      <section className="settings-group" id="settings-group-ai" data-settings-group="ai">
        <header className="settings-group-head">
          <h2 className="settings-group-title">AI 助手与模型</h2>
          <p className="settings-group-desc">运行状态、模型选择、协作权限与语音输入</p>
        </header>

      {/* 运行状态 */}
      <section className="card card-pad settings-card" data-settings-card="status">
        <div className="settings-card-head settings-status-head">
          <div>
            <h2>运行状态</h2>
          </div>
          <div className="settings-status-actions">
            <span
              className={`settings-status-pill ${aiOnline ? 'is-online' : 'is-offline'}`}
              data-settings-online={aiOnline ? 'online' : aiUnconfirmed ? 'unconfirmed' : 'offline'}
            >
              {aiOnline ? '助手在线' : aiUnconfirmed ? '待确认' : '助手离线'}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={aiRefreshing}
              onClick={() => void handleRefreshStatus()}
            >
              刷新
            </button>
          </div>
        </div>

        <div className="settings-status-grid">
          <div className="settings-status-block">
            <h3>当前使用中</h3>
            <div className="settings-summary-list">
              <div className="settings-summary-row" data-settings-connected-agent>
                <span className="settings-summary-label">当前连接 Agent</span>
                <span className="settings-summary-value">
                  {aiOnline
                    ? aiAgentDisplayName
                    : aiUnconfirmed
                      ? '待确认'
                      : aiConfigured
                        ? '待验证'
                        : '未连接'}
                </span>
              </div>
              <div className="settings-summary-row">
                <span className="settings-summary-label">日常助手</span>
                <span className="settings-summary-value">
                  <span className="settings-summary-model">{effectiveChatModel}</span>
                  <span className="settings-summary-reasoning"> · 思考 {effectiveChatReasoning}</span>
                </span>
              </div>
              <div className="settings-summary-row">
                <span className="settings-summary-label">新闻整理</span>
                <span className="settings-summary-value">
                  <span className="settings-summary-model">{effectiveNewsModel}</span>
                  <span className="settings-summary-reasoning"> · 思考 {effectiveNewsReasoning}</span>
                </span>
              </div>
              <div className="settings-summary-row">
                <span className="settings-summary-label">可用模型</span>
                <span className="settings-summary-value">{catalogCount} 个</span>
              </div>
            </div>
          </div>

          <div className="settings-status-block">
            <h3>新闻整理进度</h3>
            <div className="settings-queue-grid">
              <div className="settings-queue-item" data-settings-queue="ready">
                <span className="settings-queue-value">
                  {queueValue(['summarized', 'readyOverviews', 'done', 'organized', 'ready', 'completed'])}
                </span>
                <span className="settings-queue-label">已整理</span>
              </div>
              <div className="settings-queue-item" data-settings-queue="queued">
                <span className="settings-queue-value">
                  {queueValue(['queued', 'pending', 'waiting'])}
                </span>
                <span className="settings-queue-label">待整理</span>
              </div>
              <div className="settings-queue-item" data-settings-queue="running">
                <span className="settings-queue-value">
                  {queueValue(['runningJobs', 'running', 'processing', 'active'])}
                </span>
                <span className="settings-queue-label">整理中</span>
              </div>
              <div className="settings-queue-item" data-settings-queue="failed">
                <span className="settings-queue-value">
                  {queueValue(['failedJobs', 'failed', 'error', 'errors'])}
                </span>
                <span className="settings-queue-label">异常</span>
              </div>
            </div>
          </div>
        </div>

        <p className="settings-security-note">
          密钥仅存服务端；AI 改动须你确认后生效。
        </p>
      </section>

      {/* AI 模型 */}
      <section className="card card-pad settings-card" data-settings-card="models">
        <div className="settings-card-head">
          <div>
            <h2>AI 模型</h2>
          </div>
        </div>
        <div className="settings-grid">
          {renderSlotCard('chat', '日常助手')}
          {renderSlotCard('news', '新闻整理')}
        </div>
        <div className="settings-footer">
          <div className="settings-footer-info">
            <span className="muted small">选择即自动保存，仅对新对话和新闻整理生效。</span>
          </div>
          <div className="settings-footer-actions">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => void resetAllSlots()}
            >
              恢复全部默认
            </button>
          </div>
        </div>
      </section>

      <section className="card card-pad settings-card" id="assistant-capabilities-card" data-settings-card="ai-capabilities">
        <div className="settings-card-head">
          <div>
            <h2>助手协作权限与语音输入</h2>
            <p className="muted small">控制助手的记忆参考、文档协作、今日建议策略及语音转写接口。</p>
          </div>
        </div>

        <div className="settings-v22-row" data-cap-row="memory" data-cap-state={memoryUi.state}>
          <div>
            <div className="settings-v22-label">参考记忆与过往工作记录</div>
            <div className="muted small">
              {memoryUi.detailText} 私密项目仍严格隔离。
            </div>
          </div>
          <IosSwitch
            checked={memoryUi.checked}
            disabled={memoryUi.disabled}
            ariaLabel="参考记忆与过往工作记录"
            statusText={memoryUi.statusText}
            onChange={(checked) => void toggleAiPolicy('hostMemory', checked, '记忆参考')}
          />
        </div>

        <div className="settings-v22-row" data-cap-row="hostDocs" data-cap-state={docsUi.state}>
          <div>
            <div className="settings-v22-label">项目文档协作与草稿续写</div>
            <div className="muted small">
              {docsUi.detailText} 工作台任务与进度变更仍需你点击确认。
            </div>
          </div>
          <IosSwitch
            checked={docsUi.checked}
            disabled={docsUi.disabled}
            ariaLabel="项目文档协作与草稿续写"
            statusText={docsUi.statusText}
            onChange={(checked) => void toggleAiPolicy('hostDocs', checked, '项目文档协作')}
          />
        </div>


        <div className="settings-policy-section">
          <div className="settings-policy-head">
            <span className="settings-policy-title">今日建议与日程</span>
            <span className="muted small">同日重复生成会替换未处理的旧建议。</span>
          </div>

          <div className="settings-v22-row">
            <div>
              <div className="settings-v22-label">允许微调已有任务</div>
              <div className="muted small">优先建议顺延截止日、调优先级或转等待。</div>
            </div>
            <IosSwitch
              checked={allowTaskAdjust}
              ariaLabel="允许微调已有任务"
              statusText={allowTaskAdjust ? '已开启' : '已关闭'}
              onChange={(checked) => void toggleTodayPolicy('allowTaskAdjust', checked)}
            />
          </div>

          <div className="settings-v22-row">
            <div>
              <div className="settings-v22-label">临期项目自动补漏任务</div>
              <div className="muted small">临期或高风险项目无待办时补 1–2 条，自动去重。</div>
            </div>
            <IosSwitch
              checked={allowGapCreateTask}
              ariaLabel="临期项目自动补漏任务"
              statusText={allowGapCreateTask ? '已开启' : '已关闭'}
              onChange={(checked) => void toggleTodayPolicy('allowGapCreateTask', checked)}
            />
          </div>

          <div className="settings-v22-row">
            <div>
              <div className="settings-v22-label">允许 AI 主动规划日程时间块</div>
              <div className="muted small">关闭后只排真实约定或你指定的时间。</div>
            </div>
            <IosSwitch
              checked={allowAutoSchedule}
              ariaLabel="允许 AI 主动规划日程时间块"
              statusText={allowAutoSchedule ? '已开启' : '已关闭'}
              onChange={(checked) => void toggleTodayPolicy('allowAutoSchedule', checked)}
            />
          </div>
        </div>

        <div className="settings-v22-row" id="voice-stt-settings">
          <div>
            <div className="settings-v22-label">语音输入（STT · 自配接口）</div>
            <div className="muted small">不内置转写密钥，需自配 STT 接口；密钥仅存服务端且不回显。</div>
            <div className="voice-settings-actions">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setVoiceExpanded((v) => !v)}
              >
                {voiceExpanded ? '收起接口配置' : voiceStatus.configured ? '管理接口配置' : '填写接口配置'}
              </button>
              {voiceStatus.configured && voiceStatus.apiKeyMask ? (
                <span className="muted small">已保存密钥：{voiceStatus.apiKeyMask}</span>
              ) : null}
            </div>
          </div>
          <IosSwitch
            checked={voiceStatus.enabled}
            disabled={!voiceStatus.configured || voiceSaving}
            ariaLabel="语音输入主开关"
            statusText={
              !voiceStatus.configured ? '需先配置' : voiceStatus.enabled ? '已启用' : '已关闭'
            }
            onChange={(checked) =>
              void persistVoicePatch(
                { enabled: checked },
                checked ? '语音输入已启用' : '语音输入已关闭'
              )
            }
          />
        </div>

        {voiceExpanded ? (
          <div className="voice-settings-sub" aria-label="语音输入 BYOK 接口配置">
            <div className="voice-settings-grid">
              <label className="field">
                <span>API 地址（OpenAI 兼容）</span>
                <input
                  className="input"
                  type="url"
                  value={voiceBaseUrl}
                  placeholder="https://api.example.com/v1"
                  aria-label="STT API 地址"
                  onChange={(e) => setVoiceBaseUrl(e.target.value)}
                  onBlur={() => {
                    const trimmed = voiceBaseUrl.trim();
                    if (trimmed !== voiceStatus.baseUrl) {
                      void persistVoicePatch({ baseUrl: trimmed }, 'STT 地址已保存');
                    }
                  }}
                />
              </label>

              <label className="field">
                <span>API 密钥（仅服务端保存）</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={voiceApiKeyDraft}
                  placeholder={
                    voiceStatus.hasApiKey
                      ? `已配置（${voiceStatus.apiKeyMask || '••••'}），留空保持不变`
                      : 'sk-... 或自建网关占位值 local-no-auth'
                  }
                  aria-label="STT API 密钥"
                  onChange={(e) => setVoiceApiKeyDraft(e.target.value)}
                  onBlur={() => {
                    const trimmed = voiceApiKeyDraft.trim();
                    if (trimmed) {
                      void persistVoicePatch(
                        {
                          baseUrl: voiceBaseUrl.trim() || voiceStatus.baseUrl,
                          apiKey: trimmed,
                          model: voiceModel.trim() || 'whisper-1',
                          language: voiceLanguage,
                        },
                        'STT 密钥已安全保存'
                      );
                    }
                  }}
                />
              </label>

              <label className="field">
                <span>转写模型名</span>
                <input
                  className="input"
                  type="text"
                  value={voiceModel}
                  placeholder="sensevoice / whisper-1"
                  aria-label="STT 模型名"
                  onChange={(e) => setVoiceModel(e.target.value)}
                  onBlur={() => {
                    const trimmed = voiceModel.trim() || 'whisper-1';
                    if (trimmed !== voiceStatus.model) {
                      void persistVoicePatch({ model: trimmed }, 'STT 模型已保存');
                    }
                  }}
                />
              </label>

              <label className="field">
                <span>识别语言</span>
                <select
                  className="select"
                  value={voiceLanguage}
                  aria-label="STT 识别语言"
                  onChange={(e) => {
                    const val = e.target.value;
                    setVoiceLanguage(val);
                    void persistVoicePatch({ language: val }, '识别语言已更新');
                  }}
                >
                  <option value="zh-CN">中文（zh-CN）</option>
                  <option value="auto">自动检测（auto）</option>
                  <option value="en">英文（en）</option>
                </select>
              </label>
            </div>

            <div className="voice-settings-toggles">
              <div className="voice-settings-toggle-item">
                <div>
                  <div className="small">工作台热词轻纠错</div>
                  <div className="muted small">仅修正非 Agent 输入框中的同音词与标点。</div>
                </div>
                <IosSwitch
                  checked={voiceStatus.hotwordCorrection}
                  disabled={!voiceStatus.configured || voiceSaving}
                  ariaLabel="工作台热词轻纠错"
                  statusText={voiceStatus.hotwordCorrection ? '已开启' : '默认关闭'}
                  onChange={(checked) =>
                    void persistVoicePatch(
                      { hotwordCorrection: checked },
                      checked ? '已开启热词轻纠错' : '已关闭热词轻纠错'
                    )
                  }
                />
              </div>

              <div className="voice-settings-toggle-item">
                <div>
                  <div className="small">闪念语音说完自动保存</div>
                  <div className="muted small">关闭时先回填待确认，开启后直接保存。</div>
                </div>
                <IosSwitch
                  checked={voiceStatus.captureAutoSubmit}
                  disabled={!voiceStatus.configured || voiceSaving}
                  ariaLabel="闪念语音说完自动保存"
                  statusText={voiceStatus.captureAutoSubmit ? '自动入箱' : '先确认'}
                  onChange={(checked) =>
                    void persistVoicePatch(
                      { captureAutoSubmit: checked },
                      checked ? '已开启语音自动入箱' : '已切换为先确认再入箱'
                    )
                  }
                />
              </div>
            </div>

            <div className="voice-settings-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={voiceTesting || voiceSaving}
                onClick={() => void handleVoiceTestConnection()}
              >
                {voiceTesting ? '测试中…' : '测试连接'}
              </button>
              {voiceStatus.configured || voiceStatus.hasApiKey || voiceStatus.baseUrl ? (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={voiceSaving}
                  onClick={() => {
                    setVoiceTestResult(null);
                    void persistVoicePatch({ clearAll: true }, '已清除语音转写配置并关闭开关');
                  }}
                >
                  清除配置
                </button>
              ) : null}
              {voiceTestResult ? (
                <span className={`voice-test-msg ${voiceTestResult.ok ? 'is-ok' : 'is-error'}`}>
                  {voiceTestResult.text}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>
      </section>

      {/* 2. 资讯与学习 */}
      <section className="settings-group" id="settings-group-content" data-settings-group="content">
        <header className="settings-group-head">
          <h2 className="settings-group-title">资讯与学习</h2>
          <p className="settings-group-desc">新闻推送、英文自动翻译、每日一知与导航模块</p>
        </header>

      <section className="card card-pad settings-card" data-settings-card="content">
        <div className="settings-card-head">
          <div>
            <h2>新闻与每日一知</h2>
          </div>
        </div>

        <div className="settings-v22-row" data-module-row="news">
          <div>
            <div className="settings-v22-label">显示新闻</div>
            <div className="muted small">每篇新闻摘要调用一次助手，会占用助手额度；采集和阅读不消耗。</div>
          </div>
          <IosSwitch
            checked={moduleOn('news')}
            ariaLabel="新闻模块"
            statusText={moduleOn('news') ? '已启用' : '已停用'}
            onChange={(checked) => void toggleModule('news', checked, '新闻')}
          />
        </div>


        <div className="settings-v22-row" data-settings-row="news-auto-translate">
          <div>
            <div className="settings-v22-label">英文新闻自动翻译</div>
            <div className="muted small">
              开启后后台自动翻译英文新闻标题和摘要，正文在详情页按需翻译；会消耗助手额度。
            </div>
          </div>
          <IosSwitch
            checked={newsAutoTranslateEn}
            ariaLabel="英文新闻自动翻译"
            statusText={newsAutoTranslateEn ? '已开启' : '已关闭'}
            onChange={(checked) => void toggleNewsAutoTranslateEn(checked)}
          />
        </div>

        <div className="settings-v22-row" data-module-row="learning">
          <div>
            <div className="settings-v22-label">显示每日一知</div>
            <div className="muted small">每天最多生成 4 张学习卡片，每张调用一次助手，会占用助手额度。</div>
          </div>
          <IosSwitch
            checked={moduleOn('learning')}
            ariaLabel="每日一知模块"
            statusText={moduleOn('learning') ? '已启用' : '已停用'}
            onChange={(checked) => void toggleModule('learning', checked, '每日一知')}
          />
        </div>

        {moduleOn('learning') ? (
          <div className="settings-inline-sub" id="learning-settings">
            <label className="learn-select-label">
              <span>单篇时长（分钟）</span>
              <select
                aria-label="单篇时长（分钟）"
                value={learningDuration}
                onChange={(e) => void saveLearning({ duration: e.target.value }, '单篇时长')}
              >
                <option value="3-5">3–5</option>
                <option value="6-10">6–10</option>
                <option value="11-15">11–15</option>
              </select>
            </label>
            <label className="learn-select-label">
              <span>探索偏好</span>
              <select
                aria-label="探索偏好"
                value={learningExplore}
                onChange={(e) => void saveLearning({ explore: e.target.value }, '探索偏好')}
              >
                <option value="熟悉">熟悉</option>
                <option value="混合">混合</option>
                <option value="跨界">跨界</option>
              </select>
            </label>
          </div>
        ) : null}


        <div className="settings-v22-row">
          <div>
            <div className="settings-v22-label">应用导航</div>
          </div>
          <IosSwitch
            checked={appsNavOn}
            ariaLabel="应用导航模块"
            statusText={appsNavOn ? '已启用' : '已停用'}
            onChange={(checked) => void toggleAppsNav(checked)}
          />
        </div>

      </section>
      </section>

      {/* 3. 桌面端与悬浮窗 */}
      <section className="settings-group" id="settings-group-desktop" data-settings-group="desktop">
        <header className="settings-group-head">
          <h2 className="settings-group-title">桌面端与悬浮窗</h2>
          <p className="settings-group-desc">桌面悬浮待办显隐、关闭主窗口行为与系统轻通知</p>
        </header>

      <section className="card card-pad settings-card" data-settings-card="desktop">
        <div className="settings-card-head">
          <div>
            <h2>桌面悬浮窗与窗口关闭</h2>
            <p className="muted small">控制桌面悬浮待办的显示与关闭主窗口时的行为，更改后即时生效。</p>
          </div>
        </div>
        <div className="settings-v22-row" data-settings-desktop-widget="true">
          <div>
            <div className="settings-v22-label">显示桌面悬浮窗</div>
            <div className="muted small">工作台配置就绪并连接后显示桌面悬浮待办；关闭后仅保留主窗口。</div>
          </div>
          <IosSwitch checked={desktopWidgetVisible} ariaLabel="显示桌面悬浮窗" statusText={desktopWidgetVisible ? '已开启' : '已关闭'} onChange={(checked) => void handleToggleDesktopWidgetVisible(checked)} />
        </div>
        <div className="settings-v22-row" data-settings-close-behavior="true">
          <div>
            <div className="settings-v22-label">关闭主窗口时</div>
            <div className="muted small">点击窗口右上角关闭按钮时的动作；首次关闭前会弹窗确认并默认选中「完全退出」。</div>
          </div>
          <div className="settings-v22-controls">
            <select className="input settings-select-sm" aria-label="关闭主窗口时行为" value={desktopCloseBehavior} onChange={(e) => void handleChangeDesktopCloseBehavior(e.target.value as DesktopCloseBehavior)}>
              <option value="ask">每次询问（首次关闭确认）</option>
              <option value="exit">完全退出</option>
              <option value="tray">最小化到系统托盘</option>
            </select>
          </div>
        </div>

        <div className="settings-policy-section" data-settings-desktop-notif="true">
          <div className="settings-policy-head">
            <span className="settings-policy-title">桌面原生轻通知</span>
            <span className="muted small">仅 Windows 桌面端生效，不推送飞书/微信。</span>
          </div>

          <div className="settings-v22-row">
            <div>
              <div className="settings-v22-label">桌面原生轻通知</div>
            </div>
            <IosSwitch
              checked={desktopNotif.enabled}
              ariaLabel="桌面原生轻通知开关"
              statusText={desktopNotif.enabled ? '已开启' : '已关闭'}
              onChange={(checked) =>
                void saveDesktopNotifications(
                  { ...desktopNotif, enabled: checked },
                  '桌面原生轻通知'
                )
              }
            />
          </div>

          {desktopNotif.enabled ? (
            <>
              <div className="settings-v22-row" data-settings-desktop-notif-meeting="true">
                <div>
                  <div className="settings-v22-label">日程开始前 10 分钟提醒</div>
                </div>
                <IosSwitch
                  checked={desktopNotif.meetingBefore10m}
                  ariaLabel="会前10分钟桌面通知"
                  statusText={desktopNotif.meetingBefore10m ? '已开启' : '已关闭'}
                  onChange={(checked) =>
                    void saveDesktopNotifications(
                      { ...desktopNotif, meetingBefore10m: checked },
                      '会前提醒'
                    )
                  }
                />
              </div>

              <div className="settings-v22-row" data-settings-desktop-notif-eod="true">
                <div>
                  <div className="settings-v22-label">下班总结草稿就绪提醒</div>
                </div>
                <IosSwitch
                  checked={desktopNotif.eodReady}
                  ariaLabel="下班总结桌面通知"
                  statusText={desktopNotif.eodReady ? '已开启' : '已关闭'}
                  onChange={(checked) =>
                    void saveDesktopNotifications(
                      { ...desktopNotif, eodReady: checked },
                      '下班总结提醒'
                    )
                  }
                />
              </div>
            </>
          ) : null}

          <div className="settings-v22-row settings-desktop-notif-test-row">
            <div>
              <div className="settings-v22-label">测试桌面原生通知</div>
              {canSendDesktopNotification ? null : (
                <div className="muted small">仅桌面客户端支持系统通知</div>
              )}
              {desktopNotifTestState ? (
                <span
                  className={`settings-inline-status ${
                    desktopNotifTestState.ok ? 'is-ok' : 'is-error'
                  }`}
                  role="status"
                >
                  {desktopNotifTestState.text}
                </span>
              ) : null}
            </div>
            <div className="settings-v22-actions">
              <button
                type="button"
                className="btn btn-sm"
                data-test-desktop-notification="true"
                disabled={!canSendDesktopNotification || desktopNotifTesting}
                onClick={() => void handleTestDesktopNotification()}
              >
                {desktopNotifTesting ? '发送中…' : '发送测试通知'}
              </button>
            </div>
          </div>
        </div>

      </section>
      </section>

      {/* 4. 工作节奏与日历 */}
      <section className="settings-group" id="settings-group-schedule" data-settings-group="schedule">
        <header className="settings-group-head">
          <h2 className="settings-group-title">工作节奏与日历</h2>
          <p className="settings-group-desc">工作与午休时段、早晚巡检提醒及手动日历导入</p>
        </header>

      <section className="card card-pad settings-card" data-settings-card="schedule">
        <div className="settings-card-head">
          <div>
            <h2>工作节奏与提醒</h2>
          </div>
        </div>

        <div className="settings-v22-grid">
          <label className="field">
            <span>项目停滞提醒（超过几天无更新）</span>
            <input
              type="number"
              min={1}
              max={90}
              value={staleInput}
              aria-label="项目停滞提醒（超过几天无更新）"
              onChange={(e) => {
                const v = e.target.value;
                setStaleInput(v);
                if (v.trim() === '') return;
                const n = Number(v);
                if (Number.isFinite(n) && Number.isInteger(n) && n >= 1 && n <= 90) {
                  void saveReminderField('staleDays', n);
                }
              }}
              onBlur={() => {
                const n = clampInt(staleInput, 1, 90, staleDaysSaved);
                setStaleInput(String(n));
                void saveReminderField('staleDays', n);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </label>
          <label className="field">
            <span>临期无待办提醒（截止前几天）</span>
            <input
              type="number"
              min={1}
              max={30}
              value={nearInput}
              aria-label="临期无待办提醒（截止前几天）"
              onChange={(e) => {
                const v = e.target.value;
                setNearInput(v);
                if (v.trim() === '') return;
                const n = Number(v);
                if (Number.isFinite(n) && Number.isInteger(n) && n >= 1 && n <= 30) {
                  void saveReminderField('nearDueDays', n);
                }
              }}
              onBlur={() => {
                const n = clampInt(nearInput, 1, 30, nearDueDaysSaved);
                setNearInput(String(n));
                void saveReminderField('nearDueDays', n);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </label>
        </div>

        <div className="settings-policy-section" data-settings-work-hours>
          <div className="settings-policy-head">
            <span className="settings-policy-title">工作与午休时段</span>
          </div>

          <div className="settings-v22-row" data-settings-work-schedule>
            <div>
              <div className="settings-v22-label">工作时段</div>
              <div className="muted small">空档与时间建议只在此范围内计算。</div>
            </div>
            <div className="settings-time-range">
              <input
                type="time"
                className="input settings-time-input"
                aria-label="工作时段开始时间"
                value={workStartDraft}
                onChange={(e) => handleWorkStartChange(e.target.value)}
              />
              <span className="muted small" aria-hidden="true">
                –
              </span>
              <input
                type="time"
                className="input settings-time-input"
                aria-label="工作时段结束时间"
                value={workEndDraft}
                onChange={(e) => handleWorkEndChange(e.target.value)}
              />
            </div>
          </div>

          <div className="settings-v22-row" data-settings-lunch-break>
            <div>
              <div className="settings-v22-label">午休 / 免排时段</div>
              <div className="muted small">开启后，空档会自动避开这段时间。</div>
            </div>
            <div className="settings-v22-controls">
              {workSchedule.lunchEnabled ? (
                <div className="settings-time-range">
                  <input
                    type="time"
                    className="input settings-time-input"
                    aria-label="午休开始时间"
                    value={lunchStartDraft}
                    onChange={(e) => handleLunchStartChange(e.target.value)}
                  />
                  <span className="muted small" aria-hidden="true">
                    –
                  </span>
                  <input
                    type="time"
                    className="input settings-time-input"
                    aria-label="午休结束时间"
                    value={lunchEndDraft}
                    onChange={(e) => handleLunchEndChange(e.target.value)}
                  />
                </div>
              ) : null}
              <IosSwitch
                checked={workSchedule.lunchEnabled}
                ariaLabel="午休 / 免排时段"
                statusText={workSchedule.lunchEnabled ? '已开启' : '已关闭'}
                onChange={(checked) => toggleLunchEnabled(checked)}
              />
            </div>
          </div>
        </div>

        <div className="settings-policy-section" data-settings-patrol>
          <div className="settings-policy-head">
            <span className="settings-policy-title">工作日早晚巡检</span>
            <span className="muted small">只在法定工作日运行，草案入建议箱，不推送飞书/微信。</span>
          </div>

          <div className="settings-v22-row" data-settings-patrol-morning>
            <div>
              <div className="settings-v22-label">早间巡检（TOP 3 与空档排期草案）</div>
              {patrolPrefs.morningEnabled ? (
                <div className="settings-time-range">
                  <input
                    type="time"
                    className="input settings-time-input"
                    aria-label="早间巡检时间"
                    value={patrolMorningTimeDraft}
                    onChange={(e) => handlePatrolMorningTimeChange(e.target.value)}
                  />
                </div>
              ) : (
                <div className="muted small">已关闭</div>
              )}
            </div>
            <IosSwitch
              checked={patrolPrefs.morningEnabled}
              ariaLabel="早间巡检开关"
              statusText={patrolPrefs.morningEnabled ? '已开启' : '已关闭'}
              onChange={(checked) => handlePatrolMorningToggle(checked)}
            />
          </div>

          <div className="settings-v22-row" data-settings-patrol-eod>
            <div>
              <div className="settings-v22-label">下班前巡检（结转总结草稿）</div>
              {patrolPrefs.eodEnabled ? (
                <div className="settings-time-range">
                  <input
                    type="time"
                    className="input settings-time-input"
                    aria-label="下班前巡检时间"
                    value={patrolEodTimeDraft}
                    onChange={(e) => handlePatrolEodTimeChange(e.target.value)}
                  />
                </div>
              ) : (
                <div className="muted small">已关闭</div>
              )}
            </div>
            <IosSwitch
              checked={patrolPrefs.eodEnabled}
              ariaLabel="下班前巡检开关"
              statusText={patrolPrefs.eodEnabled ? '已开启' : '已关闭'}
              onChange={(checked) => handlePatrolEodToggle(checked)}
            />
          </div>
        </div>

      </section>

      {/* 日历（独立区块：开源 0.4.0 保留手动 .ics 导入） */}
      <section className="card card-pad settings-card" data-settings-card="calendar">
        <div className="settings-card-head">
          <div>
            <h2>日历</h2>
            <p className="muted small">手动导入 Outlook 或飞书导出的 .ics 日历文件，自动去重并以只读日程展示。</p>
          </div>
        </div>

        <div className="settings-v22-row">
          <div>
            <div className="settings-v22-label">日历</div>
          </div>
          <IosSwitch
            checked={moduleOn('calendar')}
            ariaLabel="日历模块"
            statusText={moduleOn('calendar') ? '已启用' : '已停用'}
            onChange={(checked) => void toggleModule('calendar', checked, '日历')}
          />
        </div>


        <details className="audit-details">
          <summary>导入 Outlook / 飞书日历（.ics）</summary>
          <form className="form-grid settings-details-body" onSubmit={handleSyncIcal}>
            <textarea
              className="textarea"
              rows={4}
              value={icalText}
              onChange={(e) => setIcalText(e.target.value)}
              placeholder="粘贴 .ics 内容，自动去重，只读展示"
              aria-label=".ics 日历文本"
            />
            <div>
              <button type="submit" className="btn btn-sm btn-primary" disabled={syncingIcal}>
                {syncingIcal ? '导入中…' : '导入日历'}
              </button>
            </div>
          </form>
        </details>
      </section>
      </section>

      {/* 5. 账号与安全 */}
      <section className="settings-group" id="settings-group-security" data-settings-group="security">
        <header className="settings-group-head">
          <h2 className="settings-group-title">账号与安全</h2>
          <p className="settings-group-desc">本地口令锁、登录密码与外部助手接入</p>
        </header>

      {/* 登录密码（独立区块：本地口令锁与个人登录密码） */}
      <section className="card card-pad settings-card" data-settings-card="password">
        <div className="settings-card-head">
          <div>
            <h2>登录密码</h2>
            <p className="muted small">
              管理当前账号的登录密码{standaloneDesktop ? '与本机桌面端本地口令锁' : ''}。
            </p>
          </div>
        </div>

        {standaloneDesktop ? (
          <div className="settings-local-lock-box" data-standalone-lock="true">
            <div className="settings-v22-row">
              <div>
                <div className="settings-v22-label">本地口令锁</div>
                <div className="muted small">
                  {standaloneLockIssue ? '已锁定（需恢复）' : standaloneLockOn ? '已开启' : '已关闭'}
                </div>
              </div>
              <div className="settings-local-lock-actions">
                {standaloneLockIssue ? null : standaloneLockOn ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => openStandaloneLockForm('change')}
                    >
                      修改口令
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => openStandaloneLockForm('disable')}
                    >
                      关闭口令锁
                    </button>
                  </>
                ) : standaloneLockConfigured ? (
                  <>
                    <button
                      type="button"
                      className={`btn btn-sm${lockFormOp ? '' : ' btn-primary'}`}
                      onClick={() => openStandaloneLockForm('enable_existing')}
                    >
                      重新开启
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => openStandaloneLockForm('change')}
                    >
                      修改口令
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={`btn btn-sm${lockFormOp ? '' : ' btn-primary'}`}
                    onClick={() => openStandaloneLockForm('enable_initial')}
                  >
                    开启口令锁
                  </button>
                )}
              </div>
            </div>

            {standaloneLockIssue ? (
              <div className="settings-inline-status is-error" role="alert" data-standalone-lock-recovery="true">
                {standaloneLockIssue.message}
              </div>
            ) : lockFormOp ? (
              <form
                className="settings-local-lock-form"
                onSubmit={(e) => void handleSubmitStandaloneLock(e)}
              >
                {lockFormOp === 'enable_existing' ||
                lockFormOp === 'change' ||
                lockFormOp === 'disable' ? (
                  <input
                    className="input input-sm"
                    type="password"
                    value={lockCurPwd}
                    onChange={(e) => setLockCurPwd(e.target.value)}
                    placeholder="当前口令"
                    aria-label="当前口令"
                    autoComplete="current-password"
                  />
                ) : null}
                {lockFormOp === 'enable_initial' || lockFormOp === 'change' ? (
                  <>
                    <input
                      className="input input-sm"
                      type="password"
                      minLength={6}
                      value={lockNewPwd}
                      onChange={(e) => setLockNewPwd(e.target.value)}
                      placeholder="新口令（至少 6 位）"
                      aria-label="新口令"
                      autoComplete="new-password"
                    />
                    <input
                      className="input input-sm"
                      type="password"
                      minLength={6}
                      value={lockConfirmPwd}
                      onChange={(e) => setLockConfirmPwd(e.target.value)}
                      placeholder="再次输入新口令"
                      aria-label="确认新口令"
                      autoComplete="new-password"
                    />
                  </>
                ) : null}
                <div className="settings-local-lock-actions">
                  <button type="submit" className="btn btn-sm btn-primary" disabled={lockBusy}>
                    {lockBusy
                      ? '提交中…'
                      : lockFormOp === 'disable'
                        ? '确认关闭'
                        : lockFormOp === 'change'
                          ? '确认修改'
                          : '确认开启'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={lockBusy}
                    onClick={resetStandaloneLockForm}
                  >
                    取消
                  </button>
                </div>
                {lockError ? (
                  <div className="settings-inline-status is-error" role="alert">
                    {lockError}
                  </div>
                ) : null}
              </form>
            ) : null}
          </div>
        ) : null}

        <details className="audit-details">
          <summary>修改个人登录密码</summary>
          <form className="inline-row-form settings-details-body" onSubmit={handleChangePassword}>
            <input
              className="input input-sm grow"
              type="password"
              value={curPwd}
              onChange={(e) => setCurPwd(e.target.value)}
              placeholder="当前密码"
              aria-label="当前密码"
              autoComplete="current-password"
            />
            <input
              className="input input-sm grow"
              type="password"
              minLength={6}
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              placeholder="新密码（至少 6 位）"
              aria-label="新密码"
              autoComplete="new-password"
            />
            <button type="submit" className="btn btn-sm btn-primary" disabled={changingPwd}>
              {changingPwd ? '更新中…' : '更新密码'}
            </button>
          </form>
        </details>
      </section>

      {/* 外部助手接入 */}
      <section
        className="card card-pad settings-card"
        id="settings-external-agent"
        data-settings-card="agent"
      >
        <div className="settings-card-head">
          <div>
            <h2>外部助手接入</h2>
          </div>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void refreshAgent()}>
            刷新
          </button>
        </div>

        {revealedToken ? (
          <div className="settings-token-reveal">
            <div className="small">
              <strong>新密钥仅显示这一次，请立即复制保存：</strong>
            </div>
            <div className="settings-token-row">
              <code>{revealedToken}</code>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void handleCopyToken()}
              >
                复制
              </button>
            </div>
          </div>
        ) : null}

        <div className="settings-v22-row">
          <div>
            <div className="settings-v22-label">访问密钥</div>
            <div className="muted small">
              {primaryToken
                ? `已启用（${primaryToken.prefix || '已配置'}）`
                : '尚未生成'}
            </div>
          </div>
          <div className="settings-v22-actions">
            <button
              type="button"
              className={`btn btn-sm${primaryToken ? '' : ' btn-primary'}`}
              disabled={tokenBusy}
              onClick={() => void handleRotateToken()}
            >
              {primaryToken ? '重新生成' : '生成密钥'}
            </button>
            {primaryToken ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={tokenBusy}
                onClick={() => void handleRevokeToken()}
              >
                停用
              </button>
            ) : null}
          </div>
        </div>

        <div className="settings-v22-row">
          <div>
            <div className="settings-v22-label">允许直接修改数据</div>
            <div className="muted small">关闭时只能提交建议，不能直接改动数据。</div>
          </div>
          <IosSwitch
            checked={directWriteOn}
            disabled={!canDirectWrite}
            ariaLabel="允许直接修改数据"
            statusText={directWriteOn ? '已允许' : '仅建议'}
            onChange={(checked) => void toggleDirectWrite(checked)}
          />
        </div>

        {(() => {
          const localBridgeAllowed = Boolean(aiConnection.channel.localBridgeAllowed);
          const localCliAllowed = Boolean(aiConnection.channel.localCliAllowed);

          if (!localBridgeAllowed) {
            return (
              <div
                className="settings-local-agent-box"
                id="settings-local-agent"
                data-local-agent-section="true"
                data-local-bridge-allowed="false"
              >
                <div className="settings-local-agent-head">
                  <div className="settings-local-agent-title">右侧对话通道（云端部署）</div>
                  <p className="settings-local-agent-desc">
                    当前云端部署未开启本机桥接，右侧实时对话由服务端助手通道（agent-worker）或兼容 Relay 助手提供。上方访问密钥用于外部 Skill / CLI 读取与提交建议，不会替代右侧对话通道。
                  </p>
                </div>
                <div className="settings-local-agent-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-recheck-cloud-channel="true"
                    disabled={aiRefreshing}
                    onClick={() => void handleRefreshStatus()}
                  >
                    {aiRefreshing ? '正在检测…' : '重新检测右侧通道'}
                  </button>
                  <span
                    className={`settings-inline-status ${aiOnline ? 'is-ok' : ''}`}
                    role="status"
                  >
                    {aiOnline
                      ? `右侧通道已连接（${aiAgentDisplayName}）`
                      : aiUnconfirmed
                        ? '当前状态待确认，请重新检测右侧通道'
                        : '当前仍未连接，请确认服务端助手通道已启动后重试'}
                  </span>
                </div>
              </div>
            );
          }

          return (
        <div
          className="settings-local-agent-box"
          id="settings-local-agent"
          data-local-agent-section="true"
          data-local-bridge-allowed="true"
        >
          <div className="settings-local-agent-head">
            <div className="settings-local-agent-title">连接本机 Agent（零商业模型 Key）</div>
            <p className="settings-local-agent-desc">
              {localCliAllowed
                ? '支持本机网关或本机 CLI；测试通过后右侧助手会立即连通。WorkBuddy 等外部读写助手请使用上方密钥与下方插件包。'
                : '当前部署允许连接已配置的兼容网关；测试通过后右侧助手会立即连通。'}
            </p>
          </div>

          <div className="settings-local-agent-grid">
            <div className="settings-local-agent-field is-full">
              <span>接入方式</span>
              <select
                aria-label="本机 Agent 接入方式"
                value={localAgentMode}
                onChange={(e) =>
                  handleLocalAgentModeChange(e.target.value as LocalAgentMode)
                }
              >
                <option value="disabled">未启用</option>
                <option value="openai_compat">本机或内网 OpenAI 兼容网关</option>
                {localCliAllowed ? <option value="cli_claude">本机 Claude Code CLI</option> : null}
                {localCliAllowed ? <option value="cli_codex">本机 Codex CLI</option> : null}
                {localCliAllowed ? <option value="cli_opencode">本机 OpenCode CLI</option> : null}
              </select>
            </div>

            {localAgentMode === 'openai_compat' ? (
              <>
                <div className="settings-local-agent-field">
                  <span>显示名称</span>
                  <input
                    type="text"
                    aria-label="本机 Agent 名称"
                    value={localAgentName}
                    onChange={(e) => setLocalAgentName(e.target.value)}
                    onBlur={() => {
                      if (localAgentName.trim() !== publicLocalAgent.name) {
                        void saveLocalAgentConfig({ name: localAgentName.trim() });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }}
                    placeholder="例如：本机 Agent 网关"
                  />
                </div>

                <div className="settings-local-agent-field">
                  <span>网关地址</span>
                  <input
                    type="text"
                    aria-label="本机 Agent 网关地址"
                    value={localAgentEndpoint}
                    onChange={(e) => setLocalAgentEndpoint(e.target.value)}
                    onBlur={() => {
                      const next = localAgentEndpoint.trim();
                      const saved = publicLocalAgent.endpoint || '';
                      if (next && next !== saved) {
                        void saveLocalAgentConfig({ endpoint: next });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }}
                    placeholder="https://gateway.example.com/v1/chat/completions"
                  />
                </div>

                <div className="settings-local-agent-field">
                  <span>默认模型（可选）</span>
                  <input
                    type="text"
                    aria-label="本机 Agent 模型"
                    value={localAgentModel}
                    onChange={(e) => { setLocalAgentModel(e.target.value); clearAiReceipt(); }}
                    onBlur={() => {
                      if (localAgentModel.trim() !== publicLocalAgent.model) {
                        void saveLocalAgentConfig({ model: localAgentModel.trim() });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }}
                    placeholder="留空使用网关默认模型"
                  />
                </div>

                <div className="settings-local-agent-field">
                  <span>本地网关令牌（可选，留空不校验）</span>
                  <div className="settings-token-row-inline">
                    <input
                      type="password"
                      aria-label="本地网关令牌"
                      value={localAgentTokenDraft}
                      onChange={(e) => setLocalAgentTokenDraft(e.target.value)}
                      onBlur={handleLocalAgentTokenBlur}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      }}
                      placeholder={
                        localAgentHasToken
                          ? '已配置（输入新值以更新）'
                          : '本地网关无需令牌可留空'
                      }
                      autoComplete="off"
                    />
                    {localAgentHasToken ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={localAgentSaving}
                        onClick={() =>
                          void saveLocalAgentConfig(
                            { clearLocalToken: true },
                            '已清除本地网关令牌'
                          )
                        }
                      >
                        清除令牌
                      </button>
                    ) : null}
                  </div>
                </div>
              </>
            ) : null}

            {localAgentMode === 'cli_claude' ||
            localAgentMode === 'cli_codex' ||
            localAgentMode === 'cli_opencode' ? (
              <>
                <div className="settings-local-agent-field">
                  <span>显示名称</span>
                  <input
                    type="text"
                    aria-label="本机 Agent 名称"
                    value={localAgentName}
                    onChange={(e) => setLocalAgentName(e.target.value)}
                    onBlur={() => {
                      if (localAgentName.trim() !== publicLocalAgent.name) {
                        void saveLocalAgentConfig({ name: localAgentName.trim() });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }}
                    placeholder={
                      localAgentMode === 'cli_claude'
                        ? '例如：本机 Claude Code'
                        : localAgentMode === 'cli_codex'
                          ? '例如：本机 Codex CLI'
                          : '例如：本机 OpenCode CLI'
                    }
                  />
                </div>

                {localAgentMode === 'cli_opencode' ? (
                  <div className="settings-local-agent-field">
                    <span>指定模型（可选）</span>
                    <input
                      type="text"
                      aria-label="本机 Agent 模型"
                      value={localAgentModel}
                      onChange={(e) => { setLocalAgentModel(e.target.value); clearAiReceipt(); }}
                      onBlur={() => {
                        if (localAgentModel.trim() !== publicLocalAgent.model) {
                          void saveLocalAgentConfig({ model: localAgentModel.trim() });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      }}
                      placeholder="留空使用默认"
                    />
                  </div>
                ) : null}

                <div className="settings-local-agent-field">
                  <span>本机程序</span>
                  {(() => {
                    const programStatus = formatLocalAgentProgramStatus(publicLocalAgent);
                    return (
                      <>
                        <div
                          className={`settings-local-program-status${programStatus.approved ? ' is-approved' : ''}`}
                          data-local-program-status={programStatus.approved ? 'approved' : 'unselected'}
                          role="status"
                        >
                          {programStatus.text}
                        </div>
                        {standaloneDesktop && isTauriDesktop() ? (
                          <div className="settings-token-row-inline">
                            <button type="button" className="btn btn-sm" disabled={localProgramBusy || localAgentSaving} onClick={() => {
                              handleLocalProgramAction(async () => {
                                const r = await pickLocalAgentProgram(localAgentMode);
                                return r.status === 'picked' ? { completed: true } : { completed: false, error: r.status === 'error' ? r.error : '' };
                              });
                            }}>选择程序</button>
                            <button type="button" className="btn btn-sm btn-ghost" disabled={localProgramBusy || localAgentSaving} onClick={() => {
                              handleLocalProgramAction(async () => {
                                const r = await clearLocalAgentProgram(localAgentMode);
                                return r.ok ? { completed: true } : { completed: false, error: r.error };
                              });
                            }}>移除</button>
                          </div>
                        ) : null}
                        {localProgramError ? <div className="settings-inline-error" role="alert">{localProgramError}</div> : null}
                      </>
                    );
                  })()}
                </div>
              </>
            ) : null}
          </div>

          {localAgentMode !== 'disabled' ? (
            <div className="settings-local-agent-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-test-local-agent="true"
                disabled={localAgentTesting}
                onClick={() => void handleTestLocalAgent()}
              >
                {localAgentTesting ? '测试中…' : '测试连接'}
              </button>
              {localAgentTestResult ? (
                <span
                  className={`settings-inline-status ${
                    localAgentTestResult.ok ? 'is-ok' : 'is-error'
                  }`}
                  role="status"
                >
                  {localAgentTestResult.text}
                </span>
              ) : null}
              {localAgentTestResult?.ok && aiOnline ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  data-open-assistant-test-chat="true"
                  onClick={handleOpenAssistantTestChat}
                >
                  前往右侧助手试问一句
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
          );
        })()}

        <details className="settings-prompt-details" open={activeTokens.length > 0}>
          <summary className="settings-prompt-summary">
            <span>Agent 接入提示词</span>
            {standaloneDesktop ||
            (typeof window !== 'undefined' && window.location.hostname === '127.0.0.1') ? (
              <span className="settings-local-addr-badge">本机单机地址</span>
            ) : null}
          </summary>
          <div className="settings-prompt-body">
            <div className="settings-prompt-client-row">
              <span className="settings-prompt-client-label">提示词模板</span>
              <div className="settings-mode-pills" role="group" aria-label="客户端类型">
                {PROMPT_CLIENTS.map((client) => (
                  <button
                    key={client.id}
                    type="button"
                    className={`settings-mode-pill${
                      promptClient === client.id ? ' is-active' : ''
                    }`}
                    data-prompt-client={client.id}
                    aria-pressed={promptClient === client.id}
                    onClick={() => setPromptClient(client.id)}
                  >
                    {client.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="settings-prompt-controls">
              <div className="settings-mode-pills" role="group" aria-label="接入模式">
                <button
                  type="button"
                  className={`settings-mode-pill${promptMode === 'suggest' ? ' is-active' : ''}`}
                  aria-pressed={promptMode === 'suggest'}
                  onClick={() => setPromptMode('suggest')}
                >
                  仅提交建议
                </button>
                <button
                  type="button"
                  className={`settings-mode-pill${promptMode === 'direct' ? ' is-active' : ''}`}
                  aria-pressed={promptMode === 'direct'}
                  onClick={() => setPromptMode('direct')}
                >
                  允许直接修改
                </button>
              </div>
            </div>
            <pre className="settings-prompt-preview">{agentPrompt}</pre>
            <div className="settings-v22-actions settings-prompt-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-copy-agent-prompt="true"
                onClick={() => void handleCopyAgentPrompt()}
              >
                复制提示词
              </button>
              <button
                type="button"
                className="btn btn-sm"
                data-download-skill-bundle="true"
                disabled={downloadSkillBusy}
                onClick={() => void handleDownloadSkillBundle()}
              >
                {downloadSkillBusy ? '下载中…' : '下载 Skill 插件包'}
              </button>
            </div>
          </div>
        </details>

        <details className="settings-audit-fold">
          <summary className="muted small">查看最近记录（{agentAudit.length} 条）</summary>
          {agentAudit.length > 0 ? (
            <ul className="settings-audit-list">
              {agentAudit.slice(0, 6).map((row, idx) => (
                <li key={`${row.action}-${idx}`}>
                  <span className={`badge ${row.ok ? 'badge-success' : 'badge-danger'}`}>
                    {row.ok ? '已执行' : '已拦截'}
                  </span>
                  <code>{row.action}</code>
                  <span className="muted small">
                    {row.actor}
                    {row.detail ? ` · ${row.detail}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="muted small">暂无最近记录</div>
          )}
        </details>
      </section>
      </section>

      {/* 6. 数据备份与迁移 */}
      <section className="settings-group" id="settings-group-backup" data-settings-group="backup">
        <header className="settings-group-head">
          <h2 className="settings-group-title">数据备份与迁移</h2>
          <p className="settings-group-desc">JSON/CSV 备份导出与数据迁移预检</p>
        </header>

      {/* 备份与迁移 */}
      <section className="card card-pad settings-card" data-settings-card="portability">
        <div className="settings-card-head">
          <div>
            <h2>备份与迁移</h2>
          </div>
        </div>

        <div className="settings-port-grid">
          <div className="settings-port-block">
            <div className="settings-v22-label">导出当前数据</div>
            <div className="settings-v22-actions">
              <button type="button" className="btn btn-sm" onClick={() => void handleExportJson()}>
                导出 JSON
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleExportMarkdown()}
              >
                导出 Markdown
              </button>
            </div>
          </div>

          <div className="settings-port-block">
            <div className="settings-v22-label">从文件导入</div>
            <p className="muted small">导入默认合并，不清空已有项目。</p>
            <div className="settings-import-controls">
              <select
                aria-label="导入格式"
                value={importFormat}
                onChange={(e) => {
                  setImportFormat(e.target.value as 'json' | 'csv');
                  setPreview(null);
                }}
              >
                <option value="json">JSON 备份</option>
                <option value="csv">CSV 表格</option>
              </select>
              {importFormat === 'csv' ? (
                <select
                  aria-label="CSV 类型"
                  value={csvType}
                  onChange={(e) => {
                    setCsvType(e.target.value as CsvKind);
                    setPreview(null);
                  }}
                >
                  <option value="projects">项目表</option>
                  <option value="tasks">任务表</option>
                </select>
              ) : null}
              <label className="btn btn-sm settings-file-pick">
                {importFileName || '选择文件'}
                <input
                  type="file"
                  accept=".json,.csv,application/json,text/csv"
                  className="sr-only"
                  aria-label="选择导入文件"
                  onChange={(e) => void handlePickFile(e)}
                />
              </label>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={previewing || !importText.trim()}
                onClick={() => void handlePreviewImport()}
              >
                预览
              </button>
            </div>
            <div className="settings-template-links">
              <span className="muted small">CSV 模板：</span>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => downloadCsvTemplate('projects')}
              >
                项目表
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => downloadCsvTemplate('tasks')}
              >
                任务表
              </button>
            </div>
          </div>
        </div>

        {preview ? (
          <div className="settings-import-preview">
            <div className="settings-import-stats">
              <span>
                <strong>预检结果</strong>
              </span>
              {preview.byKind.length > 0 ? (
                preview.byKind.map((k) => (
                  <span key={k.label}>
                    {k.label} +{k.add}
                    {k.conflict ? `（跳过/冲突 ${k.conflict}）` : ''}
                  </span>
                ))
              ) : (
                <>
                  <span>新增 +{preview.newCount}</span>
                  <span>重复/冲突 {preview.dupCount}</span>
                </>
              )}
            </div>
            {preview.note ? <div className="muted small text-danger">{preview.note}</div> : null}
            <div className="settings-import-apply-row">
              <label className="small">
                遇重复记录：
                <select
                  aria-label="重复条目处理策略"
                  value={strategy}
                  onChange={(e) => setStrategy(e.target.value as 'skip' | 'overwrite')}
                >
                  <option value="skip">跳过保留现有（推荐）</option>
                  <option value="overwrite">覆盖更新</option>
                </select>
              </label>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={applying}
                onClick={() => void handleApplyImport()}
              >
                {applying ? '导入中…' : '确认导入'}
              </button>
            </div>
          </div>
        ) : null}
      </section>
      </section>
    </div>
  );
}
