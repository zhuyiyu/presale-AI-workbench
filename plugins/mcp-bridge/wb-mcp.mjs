#!/usr/bin/env node
/**
 * Zero-dependency MCP (JSON-RPC 2.0 over stdio) thin bridge for Personal Workbench V3.
 * Node 22+ built-ins only. Supports both newline-delimited JSON and Content-Length framing,
 * replying in the same framing style as the incoming request.
 *
 * Base URL resolution: --url > WB_URL > WB_RUNTIME_FILE / ~/.workbench/runtime.json (baseUrl) > http://127.0.0.1:18097
 * Auth: WB_TOKEN environment variable or --token-file <path>. Tokens are never logged.
 * Writes never bypass the server-side B1 inbox gate or privacy isolation.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_INFO = Object.freeze({ name: 'personal-workbench-mcp', version: '0.4.0' });
const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_BASE_URL = 'http://127.0.0.1:18097';
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export const TOOLS = Object.freeze([
  {
    name: 'wb_status',
    description:
      'Read Personal Workbench V3 status: counts, direct-write capability, and risk sentinel summary. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'wb_today',
    description:
      "Read today's focus tasks, due/overdue tasks, waiting follow-ups, calendar events, and risk sentinel.",
    inputSchema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: 'Optional date in YYYY-MM-DD format; defaults to the server today.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_projects',
    description: 'List visible projects in Personal Workbench V3.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['active', 'all'],
          description: 'Filter by project status; defaults to active.',
        },
        q: {
          type: 'string',
          description: 'Optional keyword filter (name, client, progress summary).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_tasks',
    description: 'List visible tasks in Personal Workbench V3 with optional filtering and grouping.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['open', 'done', 'waiting', 'all'],
          description: 'Task status filter; defaults to open.',
        },
        projectId: {
          type: 'string',
          description: 'Optional project id filter.',
        },
        groupBy: {
          type: 'string',
          enum: ['time', 'project'],
          description: 'Optional grouping mode.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_events',
    description: 'List calendar events and task time blocks in a date range.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Start date in YYYY-MM-DD format.' },
        to: { type: 'string', description: 'End date in YYYY-MM-DD format.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_inbox',
    description: 'List pending inbox suggestions awaiting user confirmation (B1 write gate). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'wb_propose',
    description:
      'Submit B1 inbox suggestion cards (the default safe write path). Provide either a suggestions array or a single action + payload. Use dryRun: true to validate without persisting.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Default project id for the suggestions.' },
        summary: { type: 'string', description: 'Human-readable summary for the proposal batch.' },
        dryRun: { type: 'boolean', description: 'Validate/preview without saving suggestions.' },
        suggestions: {
          type: 'array',
          description:
            'Inbox suggestions. Each item may contain targetAction (or action), payload, summaryZh (or summary), and projectId.',
          items: {
            type: 'object',
            properties: {
              targetAction: { type: 'string' },
              action: { type: 'string' },
              payload: { type: 'object' },
              summaryZh: { type: 'string' },
              summary: { type: 'string' },
              projectId: { type: 'string' },
            },
          },
        },
        action: {
          type: 'string',
          description: 'Convenience for a single suggestion when suggestions is omitted (e.g. task.create).',
        },
        payload: {
          type: 'object',
          description: 'Convenience payload for the single action.',
        },
      },
    },
  },
  {
    name: 'wb_apply',
    description:
      'Execute a direct-write action from wb_schema (requires explicit user request and server-side direct-write enabled; otherwise returns 403 direct_write_disabled). Prefer dryRun first and pass baseVersion for optimistic locking. Record the returned batchId to undo with wb_undo.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'Action name from wb_schema, e.g. task.create, task.update, event.create, note.create.',
        },
        actionName: {
          type: 'string',
          description: 'Alias for action (action name from wb_schema).',
        },
        payload: { type: 'object', description: 'Action payload matching the action contract.' },
        baseVersion: { type: 'integer', minimum: 0, description: 'Optimistic lock base version.' },
        baseRevision: { type: 'integer', minimum: 0, description: 'Alias for baseVersion.' },
        idempotencyKey: { type: 'string', description: 'Optional idempotency key (max 128 chars).' },
        dryRun: { type: 'boolean', description: 'Preview only without persisting.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'wb_undo',
    description:
      'Undo a change batch created by a write action. Calls POST /api/actions/inbox.undo with the batch id.',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: {
          type: 'string',
          description: 'The batchId returned by wb_apply, apply, action, or doc put.',
        },
      },
      required: ['batchId'],
      additionalProperties: false,
    },
  },
  {
    name: 'wb_schema',
    description:
      'Read action contracts (action names, payload schemas, constraints) for Personal Workbench V3.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'wb_context',
    description:
      'Aggregate related projects (same client/keywords), related tasks, recent notes, upcoming 7-day events, and recent changes for an entity or query. Strictly excludes privacy-isolated projects.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional entity ID (project, task, event, or note).' },
        q: { type: 'string', description: 'Optional search keyword.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max related tasks to return.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_impact',
    description:
      'Deterministic pre-write impact assessment: checks time conflicts, workload/lunch overload, TOP3/high-priority pressure, related project deadline risks, and returns conflict-free alternative slots. Always call before rescheduling or shifting milestones.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Target action name (e.g. task.update, task.schedule_block, task.postpone, event.create, event.move).' },
        actionName: { type: 'string', description: 'Alias for action.' },
        payload: { type: 'object', description: 'Proposed action payload.' },
        date: { type: 'string', description: 'Optional reference date (YYYY-MM-DD).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_brief',
    description:
      'Generate a 30-second external-ready project brief (overview, recent completed, blockers/waiting, next actions) with zero internal IDs. Strictly excludes privacy-isolated projects.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Target project ID.' },
        days: { type: 'integer', minimum: 1, maximum: 30, description: 'Window days (default 7).' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'wb_triage',
    description:
      'Read high-signal triage snapshot: pending captures, pending inbox suggestions, overdue tasks, due follow-ups, unscheduled high-priority tasks, and stale projects.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max items per bucket.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_digest',
    description:
      'Read morning or evening structured workbench digest (TOP3, due/overdue, completed today, waiting follow-ups, events, pending captures).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['morning', 'evening'], description: 'Digest mode (default morning).' },
        date: { type: 'string', description: 'Optional YYYY-MM-DD date.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wb_capture_add',
    description:
      'Create a zero-friction quick capture entry via capture.create. Respects the server-side B1 direct-write gate (returns 403 direct_write_disabled when direct write is off).',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Raw capture text.' },
        source: { type: 'string', enum: ['web', 'widget', 'voice', 'cli', 'hotkey'], description: 'Capture source (default cli).' },
        dryRun: { type: 'boolean', description: 'Preview without persisting.' },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
  {
    name: 'wb_followup_draft',
    description:
      'Generate a concise, natural Chinese follow-up message draft for a waiting task based on contact, role, project context, and follow-up count.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Waiting task ID.' },
        tone: { type: 'string', description: 'Optional tone hint.' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
]);

function isValidHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host);
  } catch {
    return false;
  }
}

function parseLoopbackRuntimeUrl(value, file) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`runtime.json (${file}) 缺少有效的 baseUrl`);
  }
  const raw = value.trim();
  if (raw.includes('?') || raw.includes('#')) {
    throw new Error(`runtime.json (${file}) 中的 baseUrl 禁止包含 query 或 fragment：${raw}`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`runtime.json (${file}) 中的 baseUrl 格式无效：${raw}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`runtime.json (${file}) 仅接受 http 回环地址，已拒绝：${raw}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`runtime.json (${file}) 中的 baseUrl 禁止包含 userinfo：${raw}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`runtime.json (${file}) 中的 baseUrl 禁止包含 query 或 fragment：${raw}`);
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`runtime.json (${file}) 中的 baseUrl 必须为纯回环 origin（不含路径）：${raw}`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (!isLoopback) {
    throw new Error(`runtime.json (${file}) 仅允许纯回环主机（127.0.0.1/localhost/[::1]），已拒绝：${raw}`);
  }
  if (!parsed.port) {
    throw new Error(`runtime.json (${file}) 中的 baseUrl 必须包含显式端口：${raw}`);
  }
  return parsed.origin;
}

function runtimeFilePath(env = process.env) {
  const override = typeof env.WB_RUNTIME_FILE === 'string' ? env.WB_RUNTIME_FILE.trim() : '';
  if (override) return resolve(override);
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(home, '.workbench', 'runtime.json');
}

export function resolveBaseUrl(cliUrl = '', env = process.env) {
  if (typeof cliUrl === 'string' && cliUrl.trim()) {
    const candidate = cliUrl.trim();
    if (!isValidHttpUrl(candidate)) {
      throw new Error(`--url 地址无效：${candidate}`);
    }
    return candidate;
  }
  if (typeof env.WB_URL === 'string' && env.WB_URL.trim()) {
    const candidate = env.WB_URL.trim();
    if (!isValidHttpUrl(candidate)) {
      throw new Error(`WB_URL 地址无效：${candidate}`);
    }
    return candidate;
  }
  const explicit = typeof env.WB_RUNTIME_FILE === 'string' && env.WB_RUNTIME_FILE.trim() !== '';
  const file = runtimeFilePath(env);
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' && !explicit) {
      const parentDir = dirname(file);
      try {
        const st = statSync(parentDir);
        if (!st.isDirectory()) {
          throw new Error(`runtime.json (${file}) [ENOTDIR]：父路径 ${parentDir} 不是目录`);
        }
      } catch (parentErr) {
        if (parentErr?.code === 'ENOENT') {
          return DEFAULT_BASE_URL;
        }
        if (parentErr?.code) {
          const parentCode = ` [${parentErr.code}]`;
          throw new Error(
            `无法读取 runtime.json (${file})${parentCode}：${parentErr?.message || String(parentErr)}`
          );
        }
        throw parentErr;
      }
      return DEFAULT_BASE_URL;
    }
    const code = error?.code ? ` [${error.code}]` : '';
    throw new Error(`无法读取 runtime.json (${file})${code}：${error?.message || String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`runtime.json (${file}) 不是合法 JSON：${error?.message || String(error)}`);
  }
  return parseLoopbackRuntimeUrl(parsed?.baseUrl, file);
}

function parseCliArgs(argv = []) {
  const opts = { url: '', tokenFile: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--token' || arg.startsWith('--token=')) {
      throw new Error('禁止通过命令行明文参数传入令牌，请使用 WB_TOKEN 环境变量或 --token-file <path>');
    }
    if (arg === '--url') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--url 需要提供合法地址');
      opts.url = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--url=')) {
      opts.url = arg.slice('--url='.length);
      continue;
    }
    if (arg === '--token-file') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--token-file 需要提供文件路径');
      opts.tokenFile = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--token-file=')) {
      opts.tokenFile = arg.slice('--token-file='.length);
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function readToken({ tokenFile = '' }, env = process.env, stderr = process.stderr) {
  if (tokenFile) {
    const tokenPath = resolve(tokenFile);
    try {
      return readFileSync(tokenPath, 'utf8').trim();
    } catch (error) {
      stderr.write(`无法读取令牌文件 ${tokenPath}：${error.message}\n`);
      return null;
    }
  }
  if (typeof env.WB_TOKEN === 'string' && env.WB_TOKEN.trim()) {
    return env.WB_TOKEN.trim();
  }
  return '';
}

function toolSuccess(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], isError: false };
}

function toolError(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true };
}

export function createBridge({ baseUrl, token = '', actor = 'wb-mcp', fetchImpl = fetch } = {}) {
  async function apiFetch({ method = 'GET', path, body }) {
    const url = `${String(baseUrl).replace(/\/+$/, '')}${path}`;
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (actor) headers['X-WB-Actor'] = actor;
    const init = { method, headers, redirect: 'error' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (error) {
      return {
        ok: false,
        code: 'network_error',
        error: `无法连接工作台 ${url}：${error?.message || String(error)}`,
      };
    }
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        status: res.status,
        code: 'redirect_rejected',
        error: `Redirect response rejected (HTTP ${res.status}): ${url}`,
      };
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const code = data?.code || data?.error?.code || `http_${res.status}`;
      const message =
        (typeof data?.error === 'string' ? data.error : data?.error?.message) ||
        data?.message ||
        `HTTP ${res.status}`;
      return { ok: false, status: res.status, code, error: message };
    }
    return { ok: true, data };
  }

  function toResult(result) {
    if (result.ok) return toolSuccess(result.data);
    return toolError({
      ok: false,
      ...(result.status !== undefined ? { status: result.status } : {}),
      code: result.code,
      error: result.error,
    });
  }

  async function callTool(name, rawArgs) {
    const args =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

    if (name === 'wb_status') {
      return toResult(await apiFetch({ path: '/api/agent/status' }));
    }
    if (name === 'wb_schema') {
      return toResult(await apiFetch({ path: '/api/agent/schema' }));
    }
    if (name === 'wb_inbox') {
      return toResult(await apiFetch({ path: '/api/agent/inbox' }));
    }
    if (name === 'wb_today') {
      const qs = new URLSearchParams();
      if (typeof args.date === 'string' && args.date) qs.set('date', args.date);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toResult(await apiFetch({ path: `/api/agent/today${suffix}` }));
    }
    if (name === 'wb_projects') {
      const qs = new URLSearchParams();
      if (typeof args.status === 'string' && args.status) qs.set('status', args.status);
      if (typeof args.q === 'string' && args.q) qs.set('q', args.q);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toResult(await apiFetch({ path: `/api/agent/projects${suffix}` }));
    }
    if (name === 'wb_tasks') {
      const qs = new URLSearchParams();
      if (typeof args.status === 'string' && args.status) qs.set('status', args.status);
      if (typeof args.projectId === 'string' && args.projectId) qs.set('projectId', args.projectId);
      if (typeof args.groupBy === 'string' && args.groupBy) qs.set('groupBy', args.groupBy);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toResult(await apiFetch({ path: `/api/agent/tasks${suffix}` }));
    }
    if (name === 'wb_events') {
      const qs = new URLSearchParams();
      if (typeof args.from === 'string' && args.from) qs.set('from', args.from);
      if (typeof args.to === 'string' && args.to) qs.set('to', args.to);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toResult(await apiFetch({ path: `/api/agent/events${suffix}` }));
    }
    if (name === 'wb_propose') {
      let suggestions;
      if (Array.isArray(args.suggestions)) {
        suggestions = args.suggestions;
      } else if (typeof args.action === 'string' && args.action.trim()) {
        suggestions = [
          {
            targetAction: args.action.trim(),
            payload:
              args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
                ? args.payload
                : {},
            summaryZh: typeof args.summary === 'string' ? args.summary : '',
            projectId: typeof args.projectId === 'string' ? args.projectId : '',
          },
        ];
      } else {
        return toolError({
          ok: false,
          code: 'validation_error',
          error: 'suggestions array or action is required',
        });
      }
      if (suggestions.length === 0) {
        return toolError({
          ok: false,
          code: 'validation_error',
          error: 'suggestions array must not be empty',
        });
      }
      const body = {
        projectId: typeof args.projectId === 'string' ? args.projectId : '',
        summary: typeof args.summary === 'string' ? args.summary : '',
        actor,
        dryRun: Boolean(args.dryRun),
        suggestions,
      };
      return toResult(
        await apiFetch({ method: 'POST', path: '/api/agent/propose', body })
      );
    }
    if (name === 'wb_apply') {
      const actionRaw = typeof args.action === 'string' ? args.action : args.actionName;
      const action = typeof actionRaw === 'string' ? actionRaw.trim() : '';
      if (!action) {
        return toolError({
          ok: false,
          code: 'validation_error',
          error: 'action is required',
        });
      }
      const payload =
        args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
          ? args.payload
          : {};
      const baseVersion = args.baseVersion ?? args.baseRevision;
      const body = {
        via: 'cli',
        payload,
        ...(Number.isSafeInteger(baseVersion) ? { baseVersion } : {}),
        ...(typeof args.idempotencyKey === 'string' && args.idempotencyKey
          ? { idempotencyKey: args.idempotencyKey }
          : {}),
        dryRun: Boolean(args.dryRun),
      };
      return toResult(
        await apiFetch({
          method: 'POST',
          path: `/api/actions/${encodeURIComponent(action)}`,
          body,
        })
      );
    }
    if (name === 'wb_undo') {
      const batchId = typeof args.batchId === 'string' ? args.batchId.trim() : '';
      return toResult(
        await apiFetch({
          method: 'POST',
          path: '/api/actions/inbox.undo',
          body: { payload: batchId ? { batchId } : {} },
        })
      );
    }
    if (name === 'wb_context') {
      const qs = new URLSearchParams();
      if (typeof args.id === 'string' && args.id.trim()) qs.set('id', args.id.trim());
      if (typeof args.q === 'string' && args.q.trim()) qs.set('q', args.q.trim());
      if (Number.isFinite(args.limit)) qs.set('limit', String(Math.floor(args.limit)));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toResult(await apiFetch({ path: `/api/agent/context${suffix}` }));
    }
    if (name === 'wb_impact') {
      const actionRaw = typeof args.action === 'string' ? args.action : args.actionName;
      const action = typeof actionRaw === 'string' && actionRaw.trim() ? actionRaw.trim() : 'task.update';
      const payload =
        args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
          ? args.payload
          : {};
      return toResult(
        await apiFetch({
          method: 'POST',
          path: '/api/agent/impact',
          body: {
            action,
            payload,
            ...(typeof args.date === 'string' && args.date ? { date: args.date } : {}),
          },
        })
      );
    }
    if (name === 'wb_brief') {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      if (!projectId) {
        return toolError({ ok: false, code: 'validation_error', error: 'projectId is required' });
      }
      const qs = new URLSearchParams();
      if (Number.isFinite(args.days)) qs.set('days', String(Math.floor(args.days)));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toResult(
        await apiFetch({ path: `/api/agent/brief/${encodeURIComponent(projectId)}${suffix}` })
      );
    }
    if (name === 'wb_triage') {
      const qs = new URLSearchParams();
      if (Number.isFinite(args.limit)) qs.set('limit', String(Math.floor(args.limit)));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toResult(await apiFetch({ path: `/api/agent/triage${suffix}` }));
    }
    if (name === 'wb_digest') {
      const qs = new URLSearchParams();
      if (typeof args.mode === 'string' && args.mode) qs.set('mode', args.mode);
      if (typeof args.date === 'string' && args.date) qs.set('date', args.date);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toResult(await apiFetch({ path: `/api/agent/digest${suffix}` }));
    }
    if (name === 'wb_capture_add') {
      const content = typeof args.content === 'string' ? args.content.trim() : '';
      if (!content) {
        return toolError({ ok: false, code: 'validation_error', error: 'content is required' });
      }
      return toResult(
        await apiFetch({
          method: 'POST',
          path: '/api/actions/capture.create',
          body: {
            via: 'cli',
            payload: {
              content,
              source: typeof args.source === 'string' && args.source ? args.source : 'cli',
            },
            dryRun: Boolean(args.dryRun),
          },
        })
      );
    }
    if (name === 'wb_followup_draft') {
      const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      if (!taskId) {
        return toolError({ ok: false, code: 'validation_error', error: 'taskId is required' });
      }
      return toResult(
        await apiFetch({
          method: 'POST',
          path: `/api/followups/${encodeURIComponent(taskId)}/draft`,
          body: typeof args.tone === 'string' && args.tone ? { tone: args.tone } : {},
        })
      );
    }
    return toolError({
      ok: false,
      code: 'unknown_tool',
      error: `Unknown tool: ${name}`,
    });
  }

  return { callTool, apiFetch };
}

async function handleRpcMessage(message, bridge) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    const id =
      message && typeof message === 'object' && Object.prototype.hasOwnProperty.call(message, 'id')
        ? message.id
        : null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const { id, method, params } = message;

  if (typeof method !== 'string') {
    if (!hasId) return null;
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  // JSON-RPC notifications (no id), including MCP notifications/initialized, never get a response.
  if (!hasId || method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { ...SERVER_INFO },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args =
        params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments
          : {};
      if (typeof name !== 'string' || !name) {
        return {
          jsonrpc: '2.0',
          id,
          result: toolError({
            ok: false,
            code: 'validation_error',
            error: 'tool name is required',
          }),
        };
      }
      const result = await bridge.callTool(name, args);
      return { jsonrpc: '2.0', id, result };
    }
    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    }
    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    }
    if (method === 'logging/setLevel') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: error?.message || 'Internal error' },
    };
  }
}

/**
 * Attempts to read one framed message from the front of `buffer`.
 * Returns { state: 'need-more' | 'empty' | 'error' | 'message', framing, ... }.
 */
function tryReadMessage(buffer) {
  let start = 0;
  while (start < buffer.length && (buffer[start] === 0x0a || buffer[start] === 0x0d)) start += 1;
  if (start > 0) buffer = buffer.subarray(start);
  if (buffer.length === 0) return { state: 'need-more', rest: buffer };

  const head = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
  if (/^content-length\s*:/i.test(head)) {
    const idxCrlf = buffer.indexOf(Buffer.from('\r\n\r\n', 'utf8'));
    const idxLf = buffer.indexOf(Buffer.from('\n\n', 'utf8'));
    let headerEnd = -1;
    let sepLen = 0;
    if (idxCrlf !== -1 && (idxLf === -1 || idxCrlf < idxLf)) {
      headerEnd = idxCrlf;
      sepLen = 4;
    } else if (idxLf !== -1) {
      headerEnd = idxLf;
      sepLen = 2;
    }
    if (headerEnd === -1) {
      if (buffer.length > 64 * 1024) {
        return { state: 'error', framing: 'content-length', rest: Buffer.alloc(0) };
      }
      return { state: 'need-more', rest: buffer };
    }
    const headerText = buffer.subarray(0, headerEnd).toString('utf8');
    const match = /(?:^|\r?\n)content-length\s*:\s*(\d+)/i.exec(headerText);
    if (!match) {
      return {
        state: 'error',
        framing: 'content-length',
        rest: buffer.subarray(headerEnd + sepLen),
      };
    }
    const length = Number.parseInt(match[1], 10);
    const bodyStart = headerEnd + sepLen;
    if (!Number.isFinite(length) || length < 0 || length > MAX_MESSAGE_BYTES) {
      return {
        state: 'error',
        framing: 'content-length',
        rest: buffer.subarray(bodyStart),
      };
    }
    if (buffer.length < bodyStart + length) return { state: 'need-more', rest: buffer };
    const body = buffer.subarray(bodyStart, bodyStart + length);
    const rest = buffer.subarray(bodyStart + length);
    return { state: 'message', framing: 'content-length', body, rest };
  }

  const newlineIdx = buffer.indexOf(0x0a);
  if (newlineIdx === -1) {
    if (buffer.length > MAX_MESSAGE_BYTES) {
      return { state: 'error', framing: 'ndjson', rest: Buffer.alloc(0) };
    }
    return { state: 'need-more', rest: buffer };
  }
  const lineBuf = buffer.subarray(0, newlineIdx);
  const rest = buffer.subarray(newlineIdx + 1);
  const line = lineBuf.toString('utf8').replace(/\r$/, '');
  if (!line.trim()) return { state: 'empty', framing: 'ndjson', rest };
  return { state: 'message', framing: 'ndjson', body: Buffer.from(line, 'utf8'), rest };
}

function helpText() {
  return {
    ok: true,
    name: SERVER_INFO.name,
    version: SERVER_INFO.version,
    protocolVersion: PROTOCOL_VERSION,
    transport: 'stdio (newline-delimited JSON and Content-Length framing)',
    usage: 'node wb-mcp.mjs [--url <url>] [--token-file <path>]',
    baseUrlResolution: [
      '--url <url>',
      'WB_URL',
      'WB_RUNTIME_FILE / ~/.workbench/runtime.json (baseUrl)',
      'http://127.0.0.1:18097',
    ],
    auth: 'WB_TOKEN environment variable or --token-file <path>; plaintext token CLI arguments are rejected',
    tools: TOOLS.map((tool) => tool.name),
  };
}

export function startServer({
  argv = [],
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = fetch,
} = {}) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    stderr.write(`${error?.message || String(error)}\n`);
    return Promise.resolve(2);
  }

  if (opts.help) {
    stdout.write(`${JSON.stringify(helpText(), null, 2)}\n`);
    return Promise.resolve(0);
  }

  const token = readToken(opts, env, stderr);
  if (token === null) return Promise.resolve(2);

  let baseUrl;
  try {
    baseUrl = resolveBaseUrl(opts.url, env);
  } catch (error) {
    stderr.write(`${error?.message || String(error)}\n`);
    return Promise.resolve(2);
  }
  const bridge = createBridge({ baseUrl, token, fetchImpl });

  function writeMessage(message, framing) {
    const json = JSON.stringify(message);
    if (framing === 'content-length') {
      stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      stdout.write(`${json}\n`);
    }
  }

  async function handleFrame(frame) {
    if (frame.parseError) {
      writeMessage(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        frame.framing
      );
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(frame.body.toString('utf8'));
    } catch {
      writeMessage(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        frame.framing
      );
      return;
    }
    if (Array.isArray(parsed)) {
      const responses = [];
      for (const item of parsed) {
        const response = await handleRpcMessage(item, bridge);
        if (response) responses.push(response);
      }
      if (responses.length === 0) return;
      writeMessage(responses.length === 1 ? responses[0] : responses, frame.framing);
      return;
    }
    const response = await handleRpcMessage(parsed, bridge);
    if (response) writeMessage(response, frame.framing);
  }

  let buffer = Buffer.alloc(0);
  let queue = Promise.resolve();

  function processBuffer() {
    const frames = [];
    for (;;) {
      const parsed = tryReadMessage(buffer);
      if (parsed.state === 'need-more') {
        buffer = parsed.rest;
        break;
      }
      if (parsed.state === 'empty') {
        buffer = parsed.rest;
        continue;
      }
      if (parsed.state === 'error') {
        buffer = parsed.rest;
        frames.push({ framing: parsed.framing, parseError: true });
        continue;
      }
      buffer = parsed.rest;
      frames.push({ framing: parsed.framing, body: parsed.body });
    }
    for (const frame of frames) {
      queue = queue.then(() => handleFrame(frame));
    }
  }

  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const trailing = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (trailing) {
        let parsed = null;
        try {
          parsed = JSON.parse(trailing);
        } catch {
          parsed = null;
        }
        if (parsed !== null) {
          queue = queue.then(() =>
            handleFrame({ framing: 'ndjson', body: Buffer.from(trailing, 'utf8') })
          );
        }
      }
      queue.then(() => resolvePromise(0), () => resolvePromise(1));
    };

    stdin.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buffer = buffer.length ? Buffer.concat([buffer, buf]) : buf;
      processBuffer();
    });
    stdin.on('end', finish);
    stdin.on('close', finish);
    stdin.on('error', (error) => {
      stderr.write(`stdin error: ${error?.message || String(error)}\n`);
      finish();
    });
    stdin.resume();
  });
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

if (isMainModule()) {
  startServer({ argv: process.argv.slice(2) }).then((code) => {
    process.exitCode = code;
  });
}
