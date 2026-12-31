#!/usr/bin/env node
/**
 * Agent-Friendly CLI for Personal Workbench V3.1 (zero external dependencies, Node 22+).
 * Default output: structured JSON. Pass --human for readable summary.
 * Base URL resolution: --url > WB_URL > runtime.json (WB_RUNTIME_FILE or ~/.workbench/runtime.json) > http://127.0.0.1:18097
 * Auth: WB_TOKEN environment variable or --token-file <path>.
 * Exit codes: 0=ok, 2=usage/validation, 3=auth/forbidden(direct_write_disabled), 4=conflict, 5=network/server.
 */

import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CLI_VERSION = '0.4.5';

export const EXIT = Object.freeze({
  OK: 0,
  USAGE: 2,
  AUTH: 3,
  CONFLICT: 4,
  SERVER: 5,
});

export const DEFAULT_BASE_URL = 'http://127.0.0.1:18097';

/**
 * Complete L1 CLI action coverage map (enforced by automated CLI Parity test).
 * Every non-admin, non-enterprise action in ACTION_CONTRACTS maps to a first-class CLI command.
 */
export const CLI_ACTION_COVERAGE = Object.freeze({
  'project.create': 'wb project create',
  'project.update': 'wb project update',
  'project.update_progress': 'wb project progress',
  'project.archive': 'wb project archive',
  'project.delete': 'wb project delete',
  'task.create': 'wb task add',
  'task.update': 'wb task update',
  'task.toggle_done': 'wb task done',
  'task.postpone': 'wb task postpone',
  'task.to_waiting': 'wb task wait',
  'task.schedule_block': 'wb task schedule',
  'task.set_top3': 'wb task top3',
  'task.record_followup': 'wb followup snooze',
  'task.delete': 'wb task delete',
  'event.create': 'wb event create',
  'event.update': 'wb event update',
  'event.move': 'wb event move',
  'event.delete': 'wb event delete',
  'note.create': 'wb note add',
  'note.update': 'wb note update',
  'note.delete': 'wb note delete',
  'capture.create': 'wb capture add',
  'capture.update_status': 'wb capture status',
  'capture.delete': 'wb capture delete',
  'shutdown.commit': 'wb shutdown commit',
  'doc.save': 'wb doc put',
  'inbox.propose': 'wb propose',
  'inbox.update': 'wb inbox update',
  'inbox.confirm': 'wb inbox confirm',
  'inbox.ignore': 'wb inbox ignore',
  'inbox.undo': 'wb undo',
  'user.policy.update_self': 'wb settings policy',
  'user.token.create': 'wb settings token-create',
  'user.token.revoke': 'wb settings token-revoke',
  'user.settings.update': 'wb settings set',
});

function usageError(message) {
  const err = new Error(message);
  err.exitCode = EXIT.USAGE;
  return err;
}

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
    throw usageError(`runtime.json (${file}) 缺少有效的 baseUrl`);
  }
  const raw = value.trim();
  if (raw.includes('?') || raw.includes('#')) {
    throw usageError(`runtime.json (${file}) 中的 baseUrl 禁止包含 query 或 fragment：${raw}`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw usageError(`runtime.json (${file}) 中的 baseUrl 格式无效：${raw}`);
  }
  if (parsed.protocol !== 'http:') {
    throw usageError(`runtime.json (${file}) 仅接受 http 回环地址，已拒绝：${raw}`);
  }
  if (parsed.username || parsed.password) {
    throw usageError(`runtime.json (${file}) 中的 baseUrl 禁止包含 userinfo：${raw}`);
  }
  if (parsed.search || parsed.hash) {
    throw usageError(`runtime.json (${file}) 中的 baseUrl 禁止包含 query 或 fragment：${raw}`);
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw usageError(`runtime.json (${file}) 中的 baseUrl 必须为纯回环 origin（不含路径）：${raw}`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (!isLoopback) {
    throw usageError(`runtime.json (${file}) 仅允许纯回环主机（127.0.0.1/localhost/[::1]），已拒绝：${raw}`);
  }
  if (!parsed.port) {
    throw usageError(`runtime.json (${file}) 中的 baseUrl 必须包含显式端口：${raw}`);
  }
  return parsed.origin;
}

function runtimeFilePath(env = process.env) {
  const override = typeof env.WB_RUNTIME_FILE === 'string' ? env.WB_RUNTIME_FILE.trim() : '';
  if (override) return resolve(override);
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(home, '.workbench', 'runtime.json');
}

export function resolveBaseUrl(flags = {}, env = process.env) {
  if (flags.url === true) {
    throw usageError('--url 需要提供合法地址，如 --url http://127.0.0.1:18097');
  }
  if (typeof flags.url === 'string' && flags.url.trim()) {
    const candidate = flags.url.trim();
    if (!isValidHttpUrl(candidate)) {
      throw usageError(`--url 地址无效：${candidate}`);
    }
    return candidate;
  }
  if (typeof env.WB_URL === 'string' && env.WB_URL.trim()) {
    const candidate = env.WB_URL.trim();
    if (!isValidHttpUrl(candidate)) {
      throw usageError(`WB_URL 地址无效：${candidate}`);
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
          throw usageError(`runtime.json (${file}) [ENOTDIR]：父路径 ${parentDir} 不是目录`);
        }
      } catch (parentErr) {
        if (parentErr?.code === 'ENOENT') {
          return DEFAULT_BASE_URL;
        }
        if (parentErr?.code) {
          const parentCode = ` [${parentErr.code}]`;
          throw usageError(
            `无法读取 runtime.json (${file})${parentCode}：${parentErr?.message || String(parentErr)}`
          );
        }
        throw parentErr;
      }
      return DEFAULT_BASE_URL;
    }
    const code = error?.code ? ` [${error.code}]` : '';
    throw usageError(`无法读取 runtime.json (${file})${code}：${error?.message || String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw usageError(`runtime.json (${file}) 不是合法 JSON：${error?.message || String(error)}`);
  }
  return parseLoopbackRuntimeUrl(parsed?.baseUrl, file);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (key === 'token') {
      throw usageError('禁止通过命令行明文 --token 传入令牌，请改用环境变量 WB_TOKEN 或 --token-file <path>');
    }
    if (eq !== -1) {
      flags[key] = arg.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { positionals, flags };
}

function readToken(flags, env = process.env) {
  if (flags['token-file'] === true) {
    throw usageError('--token-file 需要提供令牌文件路径');
  }
  if (typeof flags['token-file'] === 'string' && flags['token-file']) {
    const tokenPath = resolve(flags['token-file']);
    try {
      return readFileSync(tokenPath, 'utf8').trim();
    } catch (error) {
      throw usageError(`无法读取令牌文件 ${tokenPath}：${error.message}`);
    }
  }
  if (typeof env.WB_TOKEN === 'string' && env.WB_TOKEN.trim()) {
    return env.WB_TOKEN.trim();
  }
  return '';
}

function readPayloadInput(flags, { optional = false } = {}) {
  if (flags.file === true) {
    throw usageError('--file 需要提供文件路径');
  }
  if (typeof flags.file === 'string' && flags.file) {
    try {
      return readFileSync(resolve(flags.file), 'utf8');
    } catch (error) {
      throw usageError(`无法读取输入文件 ${resolve(flags.file)}：${error.message}`);
    }
  }
  if (flags.stdin) {
    return readFileSync(0, 'utf8');
  }
  if (optional) return undefined;
  throw usageError('请通过 --file <path> 或 --stdin 提供输入内容');
}

function parseJsonStrict(text, label = 'input') {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw usageError(`${label} 不是合法 JSON：${error.message}`);
  }
}

function parseBoolFlag(value, fallback = undefined) {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function strFlag(flags, ...keys) {
  for (const key of keys) {
    if (typeof flags[key] === 'string' && flags[key].trim() !== '') {
      return flags[key].trim();
    }
  }
  return undefined;
}

function numFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined && flags[key] !== true) {
      const n = Number(flags[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

function statusToExitCode(status) {
  if (status === 401 || status === 403) return EXIT.AUTH;
  if (status === 409) return EXIT.CONFLICT;
  if (status >= 400 && status < 500) return EXIT.USAGE;
  return EXIT.SERVER;
}

async function apiRequest({ baseUrl, token, actor, method = 'GET', path, body, fetchImpl = fetch }) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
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
    const err = new Error(`无法连接工作台 ${url}：${error.message}`);
    err.exitCode = EXIT.SERVER;
    throw err;
  }
  if (res.status >= 300 && res.status < 400) {
    const err = new Error(`已拒绝重定向响应 (HTTP ${res.status})：${url}`);
    err.exitCode = EXIT.SERVER;
    err.httpStatus = res.status;
    err.apiCode = 'redirect_rejected';
    throw err;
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
    const err = new Error(message);
    err.exitCode = statusToExitCode(res.status);
    err.httpStatus = res.status;
    err.apiCode = code;
    throw err;
  }
  return data;
}

async function callAction({ baseUrl, token, actor, actionName, payload, flags, fetchImpl }) {
  const baseVersionRaw =
    flags['base-version'] !== undefined
      ? Number(flags['base-version'])
      : flags['base-revision'] !== undefined
        ? Number(flags['base-revision'])
        : undefined;
  const idempotencyKey =
    typeof flags['idempotency-key'] === 'string' && flags['idempotency-key']
      ? flags['idempotency-key']
      : undefined;
  return apiRequest({
    baseUrl,
    token,
    actor,
    method: 'POST',
    path: `/api/actions/${encodeURIComponent(actionName)}`,
    body: {
      via: 'cli',
      payload,
      ...(Number.isSafeInteger(baseVersionRaw) ? { baseVersion: baseVersionRaw } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      dryRun: Boolean(flags['dry-run']),
    },
    fetchImpl,
  });
}

function formatHuman(command, data, sub = '') {
  if (command === 'status') {
    const c = data.counts || {};
    const s = data.sentinel?.counts || {};
    return [
      `Personal Workbench v${data.version || '?'} (rev ${data.revision ?? 0})`,
      `项目: ${c.projects ?? 0} | 任务: ${c.tasks ?? 0} | 随手记: ${c.notes ?? 0} | 日程: ${c.events ?? 0} | 待确认建议: ${c.pendingInbox ?? 0}`,
      `Agent 直写: ${data.directWriteEnabled ? '已开启' : '关闭（仅建议）'} | 右侧通道: ${data.channelOnline ? '在线' : '离线'}`,
      `风险哨兵: 共 ${data.sentinel?.total ?? 0} 项（逾期任务 ${s.overdueTasks ?? 0} / 跟进逾期 ${s.overdueFollowUps ?? 0} / 临期无待办 ${s.nearDueNoTasks ?? 0} / 停滞 ${s.staleProjects ?? 0}）`,
    ].join('\n');
  }
  if (command === 'events') {
    const list = data.items || data.events || [];
    const lines = [`日程区间 ${data.from || ''} ~ ${data.to || ''}（共 ${list.length} 项）`];
    for (const ev of list) {
      const timeRange = ev.allDay ? '全天' : `${ev.startTime || ''}${ev.endTime ? `-${ev.endTime}` : ''}`;
      const tag = ev.kind === 'task_block' ? '[任务块]' : ev.readOnly ? '[外部只读]' : '[日程]';
      lines.push(`  ${ev.startDate} ${timeRange} ${tag} ${ev.title}`);
    }
    return lines.join('\n');
  }
  if (command === 'stale') {
    const lines = [
      `风险哨兵（${data.today} · 停滞>${data.staleDays}天 / 临期≤${data.nearDueDays}天）共 ${data.total} 项`,
    ];
    for (const t of data.overdueTasks || []) lines.push(`  [逾期任务] ${t.title}（逾期 ${t.overdueDays} 天）`);
    for (const f of data.overdueFollowUps || []) lines.push(`  [跟进逾期] ${f.title}（逾期 ${f.overdueDays} 天）`);
    for (const n of data.nearDueNoTasks || []) lines.push(`  [临期无待办] ${n.name}（${n.dateLabel} ${n.date}）`);
    for (const p of data.staleProjects || []) lines.push(`  [停滞项目] ${p.name}（${p.idleDays} 天未更新）`);
    return lines.join('\n');
  }
  if (command === 'today') {
    return [
      `今日概览 ${data.today}`,
      `- TOP3: ${(data.focus || []).length} 项`,
      `- 到期/逾期任务: ${(data.dueTasks || []).length} 项`,
      `- 等待跟进: ${(data.waitingTasks || []).length} 项`,
      `- 今日日程: ${(data.events || []).length} 项`,
      `- 风险哨兵: ${data.sentinel?.total ?? 0} 项`,
    ].join('\n');
  }
  if (command === 'projects') {
    const list = data.projects || [];
    const lines = [`项目（共 ${list.length} 个）`];
    for (const p of list) {
      const meta = [p.status || 'active', p.stage, p.priority].filter(Boolean).join(' / ');
      lines.push(
        `  - ${p.name}${p.client ? `（${p.client}）` : ''} [${meta}]${p.dueDate ? ` 截止 ${p.dueDate}` : ''}`
      );
    }
    return lines.join('\n');
  }
  if (command === 'tasks') {
    const list = data.tasks || [];
    const lines = [`任务（共 ${list.length} 项）`];
    for (const t of list) {
      lines.push(
        `  - [${t.status || 'open'}] ${t.title}${t.dueDate ? `（截止 ${t.dueDate}）` : ''}${t.projectId ? ` @${t.projectId}` : ''}`
      );
    }
    return lines.join('\n');
  }
  if (command === 'inbox' && (!sub || sub === 'list')) {
    const list = data.items || [];
    const lines = [`待确认建议（共 ${list.length} 条）`];
    for (const item of list) {
      const summary = item.summary_zh || item.summaryZh || item.action_name || item.actionName || '';
      lines.push(`  - [${item.status || 'pending'}] ${item.id ? `${item.id} ` : ''}${summary}`);
    }
    return lines.join('\n');
  }
  if (command === 'propose') {
    const items = data.items || [];
    const lines = [
      `${data.dryRun ? '建议预演（未落库）' : '已提交建议'}：${data.count ?? items.length} 条`,
    ];
    for (const item of items) {
      const summary = item?.summary_zh || item?.summaryZh || item?.summary || '';
      lines.push(`  - ${item?.id ? `${item.id} ` : ''}${summary}`);
    }
    return lines.join('\n');
  }
  if (command === 'apply') {
    if (data.dryRun) {
      return `预演通过：${data.actionName || ''}（未写入）\n${JSON.stringify(data.data ?? {}, null, 2)}`;
    }
    return `${data.ok === false ? '失败' : '已执行'}：${data.actionName || ''}${data.batchId ? `（批次 ${data.batchId}，可用 undo 撤销）` : ''}`;
  }
  if (command === 'undo') {
    const d = data.data || {};
    return `已撤销批次 ${d.undoneBatchId || ''}，还原 ${d.restoredCount ?? 0} 项`;
  }
  if (command === 'brief' && data?.brief) {
    return data.brief.plainText || JSON.stringify(data, null, 2);
  }
  if (command === 'impact') {
    const lines = [
      `影响预检 [${data.riskLevel || 'none'}] ${data.targetDate || ''}`,
      `结论：${data.summaryZh || '无冲突'}`,
    ];
    for (const alt of data.suggestedAlternatives || []) {
      lines.push(`  备选空闲时段：${alt.label}（${alt.durationMinutes}分钟）`);
    }
    return lines.join('\n');
  }
  if (command === 'context') {
    const lines = [
      `实体上下文：${data.target?.title || '未命名'}（${data.target?.type || 'query'}）`,
      `- 关联项目: ${(data.relatedProjects || []).length}`,
      `- 关联任务: ${(data.relatedTasks || []).length}`,
      `- 最近笔记: ${(data.recentNotes || []).length}`,
      `- 未来 7 天日程: ${(data.upcomingEvents || []).length}`,
    ];
    return lines.join('\n');
  }
  if (command === 'triage') {
    const c = data.counts || {};
    return [
      `巡检快照 ${data.today || ''}`,
      `- 待整理捕获: ${c.pendingCaptures ?? 0} | 待确认建议: ${c.pendingInbox ?? 0}`,
      `- 逾期任务: ${c.overdueTasks ?? 0} | 到期催办: ${c.dueFollowUps ?? 0} | 未排高优: ${c.unscheduledHigh ?? 0} | 停滞项目: ${c.staleProjects ?? 0}`,
    ].join('\n');
  }
  if (command === 'digest') {
    const s = data.summary || {};
    return [
      `${data.mode === 'evening' ? '晚间' : '晨间'}简报 ${data.date || ''}`,
      `- TOP3: ${s.focusCount ?? 0} | 到期/逾期: ${s.dueOrOverdueCount ?? 0} | 今日完成: ${s.completedTodayCount ?? 0}`,
      `- 待催办: ${s.waitingDueCount ?? 0} | 今日日程: ${s.eventsCount ?? 0} | 待整理捕获: ${s.pendingCapturesCount ?? 0}`,
    ].join('\n');
  }
  if (command === 'doc') {
    if (sub === 'get') {
      return `文档 v${data.version ?? 0}（${(data.markdown || '').length} 字符）\n${data.markdown || ''}`;
    }
    return `${data.dryRun ? '预演' : '已保存'}：${data.actionName || 'doc.save'}${data.batchId ? `（批次 ${data.batchId}）` : ''}`;
  }
  if (command === 'schema') {
    const actions = data.actions || [];
    const lines = [`工作台 Schema v${data.version || '?'}（共 ${actions.length} 个动作）`];
    for (const action of actions) {
      lines.push(`  - ${action?.name || action?.actionName || ''}`);
    }
    return lines.join('\n');
  }
  return JSON.stringify(data, null, 2);
}

function helpText() {
  return {
    ok: true,
    version: CLI_VERSION,
    usage: 'wb <command> [subcommand] [options]',
    env: [
      'WB_URL (optional; falls back to runtime.json discovery then http://127.0.0.1:18097)',
      'WB_RUNTIME_FILE (optional override for ~/.workbench/runtime.json)',
      'WB_TOKEN (Bearer wba_* token; preferred) or --token-file <path>',
      'WB_ACTOR (optional actor label)',
    ],
    baseUrlResolution: [
      '--url <url>',
      'WB_URL',
      'WB_RUNTIME_FILE / ~/.workbench/runtime.json (baseUrl)',
      'http://127.0.0.1:18097',
    ],
    commands: [
      'help | --help',
      'schema | status | actions',
      'today [--date YYYY-MM-DD] | stale [--stale-days N] [--near-due-days N]',
      'projects [--status active|all] [--q keyword] | tasks [--status open|done|waiting|all] [--project id] [--group-by time|project]',
      'events [--from YYYY-MM-DD] [--to YYYY-MM-DD]',
      'inbox [list | update <id> ... | confirm <id> | ignore <id>]',
      'project create|update|progress|archive|delete|detail ...',
      'task add|update|done|postpone|wait|schedule|top3|delete ...',
      'event create|update|move|delete ...',
      'note add|update|pin|delete ...',
      'capture add|list|triage|status|archive|delete ...',
      'followup list|snooze|draft ...',
      'shutdown preview|commit ...',
      'settings get|set|policy|token-create|token-revoke ...',
      'context [<id> | --q keyword] [--limit N]',
      'impact --action <name> (--file path | --stdin | --id ... --due ... --start ... --end ...)',
      'brief <projectId> [--days 7] [--format json|text|markdown]',
      'triage [--limit 20]',
      'digest [--mode morning|evening] [--date YYYY-MM-DD]',
      'propose [--file path | --stdin] [--action name] [--summary text] [--project-id id] [--dry-run]',
      'apply [--action name] [--file path | --stdin] [--base-version N] [--idempotency-key K] [--dry-run]',
      'action <name> (--file path | --stdin) [--base-version N] [--idempotency-key K] [--dry-run]',
      'undo [<batchId> | --batch-id <id>]',
      'doc get --project id [--task id] | doc put --project id [--task id] --base-version N (--file path | --stdin)',
      'export [--format json|markdown] [--out path-or-dir]',
      'import --file path [--format json|csv] [--kind projects|tasks] [--mode propose|direct] [--strategy skip|overwrite] [--dry-run]',
    ],
    exitCodes: EXIT,
  };
}

export async function runCli(
  argv,
  { env = process.env, stdout = process.stdout, stderr = process.stderr, fetchImpl = fetch } = {}
) {
  try {
    const { positionals, flags } = parseArgs(argv);
    const cmd = positionals[0] || 'help';
    const sub = positionals[1] || '';
    const arg2 = positionals[2] || '';
    const human = Boolean(flags.human);

    if (cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help) {
      const h = helpText();
      stdout.write(`${JSON.stringify(h, null, 2)}\n`);
      return EXIT.OK;
    }

    const baseUrl = resolveBaseUrl(flags, env);
    const token = readToken(flags, env);
    const actor = String(flags.actor || env.WB_ACTOR || 'wb-cli');
    const reqCtx = { baseUrl, token, actor, flags, fetchImpl };

    let result;
    let rawTextOutput = null;

    if (cmd === 'status') {
      result = await apiRequest({ baseUrl, token, actor, path: '/api/agent/status', fetchImpl });
    } else if (cmd === 'schema') {
      result = await apiRequest({ baseUrl, token, actor, path: '/api/agent/schema', fetchImpl });
    } else if (cmd === 'actions') {
      result = await apiRequest({ baseUrl, token, actor, path: '/api/actions', fetchImpl });
    } else if (cmd === 'action') {
      const actionName = sub || (typeof flags.action === 'string' ? flags.action : '');
      if (!actionName) {
        throw usageError('action 命令需要指定动作名，如 wb action event.create --file ...');
      }
      const raw = parseJsonStrict(readPayloadInput(flags), 'action');
      const baseVersionRaw =
        flags['base-version'] !== undefined
          ? Number(flags['base-version'])
          : flags['base-revision'] !== undefined
            ? Number(flags['base-revision'])
            : (raw?.baseVersion ?? raw?.baseRevision);
      const payload =
        raw && typeof raw === 'object' && !Array.isArray(raw) && raw.payload && typeof raw.payload === 'object'
          ? raw.payload
          : raw && typeof raw === 'object' && !Array.isArray(raw) && raw.input && typeof raw.input === 'object'
            ? raw.input
            : raw;
      const idempotencyKey =
        typeof flags['idempotency-key'] === 'string' && flags['idempotency-key']
          ? flags['idempotency-key']
          : typeof raw?.idempotencyKey === 'string'
            ? raw.idempotencyKey
            : undefined;
      result = await apiRequest({
        baseUrl,
        token,
        actor,
        method: 'POST',
        path: `/api/actions/${encodeURIComponent(actionName)}`,
        body: {
          via: 'cli',
          payload,
          ...(Number.isSafeInteger(baseVersionRaw) ? { baseVersion: baseVersionRaw } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          dryRun: Boolean(flags['dry-run']) || Boolean(raw?.dryRun),
        },
        fetchImpl,
      });
    } else if (cmd === 'today') {
      const qs = new URLSearchParams();
      if (flags.date) qs.set('date', String(flags.date));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/today${suffix}`, fetchImpl });
    } else if (cmd === 'stale') {
      const qs = new URLSearchParams();
      if (flags['stale-days'] !== undefined) qs.set('staleDays', String(flags['stale-days']));
      if (flags['near-due-days'] !== undefined) qs.set('nearDueDays', String(flags['near-due-days']));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/stale${suffix}`, fetchImpl });
    } else if (cmd === 'projects') {
      const qs = new URLSearchParams();
      if (flags.status) qs.set('status', String(flags.status));
      if (flags.q) qs.set('q', String(flags.q));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/projects${suffix}`, fetchImpl });
    } else if (cmd === 'tasks') {
      const qs = new URLSearchParams();
      if (flags.status) qs.set('status', String(flags.status));
      if (flags.project) qs.set('projectId', String(flags.project));
      if (flags['project-id']) qs.set('projectId', String(flags['project-id']));
      if (flags['group-by']) qs.set('groupBy', String(flags['group-by']));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/tasks${suffix}`, fetchImpl });
    } else if (cmd === 'events') {
      const qs = new URLSearchParams();
      if (flags.from) qs.set('from', String(flags.from));
      if (flags.to) qs.set('to', String(flags.to));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/events${suffix}`, fetchImpl });
    } else if (cmd === 'inbox') {
      if (!sub || sub === 'list') {
        result = await apiRequest({ baseUrl, token, actor, path: '/api/agent/inbox', fetchImpl });
      } else if (sub === 'confirm') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('inbox confirm 需要提供建议 ID');
        const rawOverride = readPayloadInput(flags, { optional: true });
        const payload = {
          id,
          ...(rawOverride ? { payloadOverride: parseJsonStrict(rawOverride, 'inbox confirm') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'inbox.confirm', payload });
      } else if (sub === 'ignore') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('inbox ignore 需要提供建议 ID');
        result = await callAction({ ...reqCtx, actionName: 'inbox.ignore', payload: { id } });
      } else if (sub === 'update') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('inbox update 需要提供建议 ID');
        const rawInput = readPayloadInput(flags, { optional: true });
        const parsed = rawInput ? parseJsonStrict(rawInput, 'inbox update') : {};
        const payload = {
          ...parsed,
          id,
          ...(strFlag(flags, 'summary') ? { summaryZh: strFlag(flags, 'summary') } : {}),
          ...(strFlag(flags, 'action') ? { targetAction: strFlag(flags, 'action') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'inbox.update', payload });
      } else {
        throw usageError('inbox 仅支持 list / confirm / ignore / update');
      }
    } else if (cmd === 'project') {
      if (sub === 'detail') {
        const id = arg2 || strFlag(flags, 'id', 'project');
        if (!id) throw usageError('project detail 需要项目 ID');
        result = await apiRequest({
          baseUrl,
          token,
          actor,
          path: `/api/agent/context?id=${encodeURIComponent(id)}`,
          fetchImpl,
        });
      } else if (sub === 'create') {
        const name = strFlag(flags, 'name', 'title') || arg2;
        if (!name) throw usageError('project create 需要 --name <项目名>');
        const payload = {
          name,
          ...(strFlag(flags, 'client') ? { client: strFlag(flags, 'client') } : {}),
          ...(strFlag(flags, 'type') ? { type: strFlag(flags, 'type') } : {}),
          ...(strFlag(flags, 'stage') ? { stage: strFlag(flags, 'stage') } : {}),
          ...(strFlag(flags, 'priority') ? { priority: strFlag(flags, 'priority') } : {}),
          ...(strFlag(flags, 'risk') ? { risk: strFlag(flags, 'risk') } : {}),
          ...(strFlag(flags, 'due', 'due-date') ? { dueDate: strFlag(flags, 'due', 'due-date') } : {}),
          ...(strFlag(flags, 'ai-scope') ? { aiScopePolicy: strFlag(flags, 'ai-scope') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'project.create', payload });
      } else if (sub === 'update') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('project update 需要项目 ID');
        const payload = {
          id,
          ...(strFlag(flags, 'name', 'title') ? { name: strFlag(flags, 'name', 'title') } : {}),
          ...(strFlag(flags, 'client') ? { client: strFlag(flags, 'client') } : {}),
          ...(strFlag(flags, 'type') ? { type: strFlag(flags, 'type') } : {}),
          ...(strFlag(flags, 'stage') ? { stage: strFlag(flags, 'stage') } : {}),
          ...(strFlag(flags, 'status') ? { status: strFlag(flags, 'status') } : {}),
          ...(strFlag(flags, 'priority') ? { priority: strFlag(flags, 'priority') } : {}),
          ...(strFlag(flags, 'risk') ? { risk: strFlag(flags, 'risk') } : {}),
          ...(strFlag(flags, 'summary', 'progress-summary')
            ? { progressSummary: strFlag(flags, 'summary', 'progress-summary') }
            : {}),
          ...(strFlag(flags, 'next-step') ? { nextStep: strFlag(flags, 'next-step') } : {}),
          ...(strFlag(flags, 'due', 'due-date') ? { dueDate: strFlag(flags, 'due', 'due-date') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'project.update', payload });
      } else if (sub === 'progress' || sub === 'stage') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('project progress 需要项目 ID');
        const payload = {
          id,
          ...(strFlag(flags, 'stage') ? { stage: strFlag(flags, 'stage') } : {}),
          ...(strFlag(flags, 'summary', 'progress-summary')
            ? { progressSummary: strFlag(flags, 'summary', 'progress-summary') }
            : {}),
          ...(strFlag(flags, 'next-step') ? { nextStep: strFlag(flags, 'next-step') } : {}),
          ...(strFlag(flags, 'risk') ? { risk: strFlag(flags, 'risk') } : {}),
          ...(strFlag(flags, 'due', 'due-date') ? { dueDate: strFlag(flags, 'due', 'due-date') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'project.update_progress', payload });
      } else if (sub === 'archive') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('project archive 需要项目 ID');
        const archived = parseBoolFlag(flags.archived, true);
        result = await callAction({ ...reqCtx, actionName: 'project.archive', payload: { id, archived } });
      } else if (sub === 'delete') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('project delete 需要项目 ID');
        result = await callAction({ ...reqCtx, actionName: 'project.delete', payload: { id } });
      } else {
        throw usageError('project 仅支持 create / update / progress / archive / delete / detail');
      }
    } else if (cmd === 'task') {
      if (sub === 'add' || sub === 'create') {
        const title = strFlag(flags, 'title') || arg2;
        if (!title) throw usageError('task add 需要 --title <标题>');
        const payload = {
          title,
          ...(strFlag(flags, 'project', 'project-id')
            ? { projectId: strFlag(flags, 'project', 'project-id') }
            : {}),
          ...(strFlag(flags, 'priority') ? { priority: strFlag(flags, 'priority') } : {}),
          ...(strFlag(flags, 'status') ? { status: strFlag(flags, 'status') } : {}),
          ...(strFlag(flags, 'due', 'due-date') ? { dueDate: strFlag(flags, 'due', 'due-date') } : {}),
          ...(strFlag(flags, 'follow-up', 'follow-up-date')
            ? { followUpDate: strFlag(flags, 'follow-up', 'follow-up-date') }
            : {}),
          ...(strFlag(flags, 'wait-for', 'waiting-for')
            ? { waitingFor: strFlag(flags, 'wait-for', 'waiting-for') }
            : {}),
          ...(strFlag(flags, 'wait-contact', 'contact')
            ? { waitContact: strFlag(flags, 'wait-contact', 'contact') }
            : {}),
          ...(strFlag(flags, 'wait-role', 'contact-role')
            ? { waitContactRole: strFlag(flags, 'wait-role', 'contact-role') }
            : {}),
          ...(numFlag(flags, 'estimated', 'estimated-minutes') !== undefined
            ? { estimatedMinutes: numFlag(flags, 'estimated', 'estimated-minutes') }
            : {}),
          ...(strFlag(flags, 'date', 'scheduled-date')
            ? { scheduledDate: strFlag(flags, 'date', 'scheduled-date') }
            : {}),
          ...(strFlag(flags, 'start', 'scheduled-start')
            ? { scheduledStart: strFlag(flags, 'start', 'scheduled-start') }
            : {}),
          ...(strFlag(flags, 'end', 'scheduled-end')
            ? { scheduledEnd: strFlag(flags, 'end', 'scheduled-end') }
            : {}),
          ...(strFlag(flags, 'note') ? { note: strFlag(flags, 'note') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'task.create', payload });
      } else if (sub === 'update') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('task update 需要任务 ID');
        const payload = {
          id,
          ...(strFlag(flags, 'title') ? { title: strFlag(flags, 'title') } : {}),
          ...(strFlag(flags, 'project', 'project-id')
            ? { projectId: strFlag(flags, 'project', 'project-id') }
            : {}),
          ...(strFlag(flags, 'status') ? { status: strFlag(flags, 'status') } : {}),
          ...(strFlag(flags, 'priority') ? { priority: strFlag(flags, 'priority') } : {}),
          ...(strFlag(flags, 'due', 'due-date') ? { dueDate: strFlag(flags, 'due', 'due-date') } : {}),
          ...(strFlag(flags, 'follow-up', 'follow-up-date')
            ? { followUpDate: strFlag(flags, 'follow-up', 'follow-up-date') }
            : {}),
          ...(strFlag(flags, 'wait-for', 'waiting-for')
            ? { waitingFor: strFlag(flags, 'wait-for', 'waiting-for') }
            : {}),
          ...(strFlag(flags, 'wait-contact', 'contact')
            ? { waitContact: strFlag(flags, 'wait-contact', 'contact') }
            : {}),
          ...(strFlag(flags, 'wait-role', 'contact-role')
            ? { waitContactRole: strFlag(flags, 'wait-role', 'contact-role') }
            : {}),
          ...(numFlag(flags, 'estimated', 'estimated-minutes') !== undefined
            ? { estimatedMinutes: numFlag(flags, 'estimated', 'estimated-minutes') }
            : {}),
          ...(strFlag(flags, 'date', 'scheduled-date')
            ? { scheduledDate: strFlag(flags, 'date', 'scheduled-date') }
            : {}),
          ...(strFlag(flags, 'start', 'scheduled-start')
            ? { scheduledStart: strFlag(flags, 'start', 'scheduled-start') }
            : {}),
          ...(strFlag(flags, 'end', 'scheduled-end')
            ? { scheduledEnd: strFlag(flags, 'end', 'scheduled-end') }
            : {}),
          ...(strFlag(flags, 'note') ? { note: strFlag(flags, 'note') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'task.update', payload });
      } else if (sub === 'done') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('task done 需要任务 ID');
        const done = parseBoolFlag(flags.done, true);
        result = await callAction({ ...reqCtx, actionName: 'task.toggle_done', payload: { id, done } });
      } else if (sub === 'postpone') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('task postpone 需要任务 ID');
        const payload = {
          id,
          ...(numFlag(flags, 'days') !== undefined ? { days: numFlag(flags, 'days') } : {}),
          ...(strFlag(flags, 'due', 'due-date') ? { dueDate: strFlag(flags, 'due', 'due-date') } : {}),
          ...(strFlag(flags, 'follow-up', 'follow-up-date')
            ? { followUpDate: strFlag(flags, 'follow-up', 'follow-up-date') }
            : {}),
          ...(strFlag(flags, 'date', 'scheduled-date')
            ? { scheduledDate: strFlag(flags, 'date', 'scheduled-date') }
            : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'task.postpone', payload });
      } else if (sub === 'wait') {
        const id = arg2 || strFlag(flags, 'id');
        const waitingFor = strFlag(flags, 'wait-for', 'waiting-for', 'contact', 'wait-contact');
        if (!id || !waitingFor) throw usageError('task wait 需要任务 ID 与 --wait-for <等待对象>');
        const payload = {
          id,
          waitingFor,
          ...(strFlag(flags, 'wait-contact', 'contact')
            ? { waitContact: strFlag(flags, 'wait-contact', 'contact') }
            : {}),
          ...(strFlag(flags, 'wait-role', 'contact-role')
            ? { waitContactRole: strFlag(flags, 'wait-role', 'contact-role') }
            : {}),
          ...(strFlag(flags, 'follow-up', 'follow-up-date')
            ? { followUpDate: strFlag(flags, 'follow-up', 'follow-up-date') }
            : {}),
          ...(strFlag(flags, 'note') ? { note: strFlag(flags, 'note') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'task.to_waiting', payload });
      } else if (sub === 'schedule' || sub === 'move') {
        const id = arg2 || strFlag(flags, 'id');
        const scheduledDate = strFlag(flags, 'date', 'scheduled-date');
        if (!id || !scheduledDate) throw usageError('task schedule 需要任务 ID 与 --date YYYY-MM-DD');
        const payload = {
          id,
          scheduledDate,
          ...(strFlag(flags, 'start', 'scheduled-start')
            ? { scheduledStart: strFlag(flags, 'start', 'scheduled-start') }
            : {}),
          ...(strFlag(flags, 'end', 'scheduled-end')
            ? { scheduledEnd: strFlag(flags, 'end', 'scheduled-end') }
            : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'task.schedule_block', payload });
      } else if (sub === 'top3') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('task top3 需要任务 ID');
        const payload = {
          id,
          pinned: parseBoolFlag(flags.pinned, true),
          ...(strFlag(flags, 'date') ? { date: strFlag(flags, 'date') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'task.set_top3', payload });
      } else if (sub === 'delete') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('task delete 需要任务 ID');
        result = await callAction({ ...reqCtx, actionName: 'task.delete', payload: { id } });
      } else {
        throw usageError('task 仅支持 add / update / done / postpone / wait / schedule / top3 / delete');
      }
    } else if (cmd === 'event') {
      if (sub === 'create' || sub === 'add') {
        const title = strFlag(flags, 'title') || arg2;
        const startDate = strFlag(flags, 'date', 'start-date');
        if (!title || !startDate) throw usageError('event create 需要 --title 与 --date YYYY-MM-DD');
        const payload = {
          title,
          startDate,
          endDate: strFlag(flags, 'end-date') || startDate,
          ...(strFlag(flags, 'start', 'start-time')
            ? { startTime: strFlag(flags, 'start', 'start-time') }
            : {}),
          ...(strFlag(flags, 'end', 'end-time') ? { endTime: strFlag(flags, 'end', 'end-time') } : {}),
          ...(flags['all-day'] !== undefined ? { allDay: parseBoolFlag(flags['all-day'], true) } : {}),
          ...(strFlag(flags, 'project', 'project-id')
            ? { projectId: strFlag(flags, 'project', 'project-id') }
            : {}),
          ...(strFlag(flags, 'location') ? { location: strFlag(flags, 'location') } : {}),
          ...(strFlag(flags, 'category') ? { category: strFlag(flags, 'category') } : {}),
          ...(strFlag(flags, 'rrule') ? { rrule: strFlag(flags, 'rrule') } : {}),
          ...(strFlag(flags, 'note') ? { note: strFlag(flags, 'note') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'event.create', payload });
      } else if (sub === 'update') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('event update 需要日程 ID');
        const payload = {
          id,
          ...(strFlag(flags, 'title') ? { title: strFlag(flags, 'title') } : {}),
          ...(strFlag(flags, 'date', 'start-date')
            ? { startDate: strFlag(flags, 'date', 'start-date') }
            : {}),
          ...(strFlag(flags, 'end-date') ? { endDate: strFlag(flags, 'end-date') } : {}),
          ...(strFlag(flags, 'start', 'start-time')
            ? { startTime: strFlag(flags, 'start', 'start-time') }
            : {}),
          ...(strFlag(flags, 'end', 'end-time') ? { endTime: strFlag(flags, 'end', 'end-time') } : {}),
          ...(flags['all-day'] !== undefined ? { allDay: parseBoolFlag(flags['all-day'], true) } : {}),
          ...(strFlag(flags, 'location') ? { location: strFlag(flags, 'location') } : {}),
          ...(strFlag(flags, 'note') ? { note: strFlag(flags, 'note') } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'event.update', payload });
      } else if (sub === 'move') {
        const id = arg2 || strFlag(flags, 'id');
        const startDate = strFlag(flags, 'date', 'start-date');
        if (!id || !startDate) throw usageError('event move 需要日程 ID 与 --date YYYY-MM-DD');
        const payload = {
          id,
          startDate,
          ...(strFlag(flags, 'end-date') ? { endDate: strFlag(flags, 'end-date') } : {}),
          ...(strFlag(flags, 'start', 'start-time')
            ? { startTime: strFlag(flags, 'start', 'start-time') }
            : {}),
          ...(strFlag(flags, 'end', 'end-time') ? { endTime: strFlag(flags, 'end', 'end-time') } : {}),
          ...(flags['all-day'] !== undefined ? { allDay: parseBoolFlag(flags['all-day'], true) } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'event.move', payload });
      } else if (sub === 'delete') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('event delete 需要日程 ID');
        result = await callAction({ ...reqCtx, actionName: 'event.delete', payload: { id } });
      } else {
        throw usageError('event 仅支持 create / update / move / delete');
      }
    } else if (cmd === 'note') {
      if (sub === 'add' || sub === 'create') {
        const content = strFlag(flags, 'content', 'text') || arg2 || readPayloadInput(flags, { optional: true });
        if (!content || !content.trim()) throw usageError('note add 需要内容或 --content <内容>');
        const payload = {
          content: content.trim(),
          ...(strFlag(flags, 'project', 'project-id')
            ? { projectId: strFlag(flags, 'project', 'project-id') }
            : {}),
          ...(strFlag(flags, 'category') ? { category: strFlag(flags, 'category') } : {}),
          ...(flags.pinned !== undefined ? { pinned: parseBoolFlag(flags.pinned, true) } : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'note.create', payload });
      } else if (sub === 'update' || sub === 'pin') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError(`note ${sub} 需要随手记 ID`);
        const payload = {
          id,
          ...(strFlag(flags, 'content', 'text') ? { content: strFlag(flags, 'content', 'text') } : {}),
          ...(strFlag(flags, 'category') ? { category: strFlag(flags, 'category') } : {}),
          ...(sub === 'pin'
            ? { pinned: parseBoolFlag(flags.pinned, true) }
            : flags.pinned !== undefined
              ? { pinned: parseBoolFlag(flags.pinned, true) }
              : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'note.update', payload });
      } else if (sub === 'delete') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('note delete 需要随手记 ID');
        result = await callAction({ ...reqCtx, actionName: 'note.delete', payload: { id } });
      } else {
        throw usageError('note 仅支持 add / update / pin / delete');
      }
    } else if (cmd === 'capture') {
      if (sub === 'add' || sub === 'create') {
        const content = strFlag(flags, 'content', 'text') || positionals.slice(2).join(' ').trim();
        if (!content) throw usageError('capture add 需要内容，如 wb capture add "明天约张工对方案"');
        const payload = {
          content,
          source: strFlag(flags, 'source') || 'cli',
        };
        result = await callAction({ ...reqCtx, actionName: 'capture.create', payload });
      } else if (!sub || sub === 'list') {
        const qs = new URLSearchParams();
        if (strFlag(flags, 'status')) qs.set('status', strFlag(flags, 'status'));
        if (numFlag(flags, 'limit') !== undefined) qs.set('limit', String(numFlag(flags, 'limit')));
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        result = await apiRequest({ baseUrl, token, actor, path: `/api/captures${suffix}`, fetchImpl });
      } else if (sub === 'triage') {
        const captureIds = arg2 ? [arg2] : strFlag(flags, 'id') ? [strFlag(flags, 'id')] : undefined;
        result = await apiRequest({
          baseUrl,
          token,
          actor,
          method: 'POST',
          path: '/api/captures/triage',
          body: {
            ...(captureIds ? { captureIds } : {}),
            ...(numFlag(flags, 'limit') !== undefined ? { limit: numFlag(flags, 'limit') } : {}),
          },
          fetchImpl,
        });
      } else if (sub === 'status' || sub === 'archive') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError(`capture ${sub} 需要捕获 ID`);
        const status = sub === 'archive' ? 'archived' : strFlag(flags, 'status') || 'triaged';
        result = await callAction({ ...reqCtx, actionName: 'capture.update_status', payload: { id, status } });
      } else if (sub === 'delete') {
        const id = arg2 || strFlag(flags, 'id');
        if (!id) throw usageError('capture delete 需要捕获 ID');
        result = await callAction({ ...reqCtx, actionName: 'capture.delete', payload: { id } });
      } else {
        throw usageError('capture 仅支持 add / list / triage / status / archive / delete');
      }
    } else if (cmd === 'followup') {
      if (!sub || sub === 'list') {
        const qs = new URLSearchParams();
        if (strFlag(flags, 'date')) qs.set('date', strFlag(flags, 'date'));
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        result = await apiRequest({ baseUrl, token, actor, path: `/api/followups${suffix}`, fetchImpl });
      } else if (sub === 'draft') {
        const taskId = arg2 || strFlag(flags, 'id', 'task');
        if (!taskId) throw usageError('followup draft 需要任务 ID');
        result = await apiRequest({
          baseUrl,
          token,
          actor,
          method: 'POST',
          path: `/api/followups/${encodeURIComponent(taskId)}/draft`,
          body: {
            ...(strFlag(flags, 'tone') ? { tone: strFlag(flags, 'tone') } : {}),
          },
          fetchImpl,
        });
      } else if (sub === 'snooze' || sub === 'record') {
        const id = arg2 || strFlag(flags, 'id', 'task');
        if (!id) throw usageError('followup snooze 需要任务 ID');
        const payload = {
          id,
          ...(numFlag(flags, 'days', 'workdays') !== undefined
            ? { snoozeWorkdays: numFlag(flags, 'days', 'workdays') }
            : {}),
          ...(strFlag(flags, 'note') ? { note: strFlag(flags, 'note') } : {}),
          ...(flags['append-note'] !== undefined
            ? { appendProjectNote: parseBoolFlag(flags['append-note'], true) }
            : {}),
        };
        result = await callAction({ ...reqCtx, actionName: 'task.record_followup', payload });
      } else {
        throw usageError('followup 仅支持 list / draft / snooze');
      }
    } else if (cmd === 'shutdown') {
      if (!sub || sub === 'preview') {
        const qs = new URLSearchParams();
        if (strFlag(flags, 'date')) qs.set('date', strFlag(flags, 'date'));
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        result = await apiRequest({ baseUrl, token, actor, path: `/api/shutdown/preview${suffix}`, fetchImpl });
      } else if (sub === 'commit') {
        const raw = parseJsonStrict(readPayloadInput(flags), 'shutdown commit');
        result = await callAction({ ...reqCtx, actionName: 'shutdown.commit', payload: raw });
      } else {
        throw usageError('shutdown 仅支持 preview / commit');
      }
    } else if (cmd === 'settings') {
      if (!sub || sub === 'get') {
        result = await apiRequest({ baseUrl, token, actor, path: '/api/agent/settings', fetchImpl });
      } else if (sub === 'set') {
        const rawInput = readPayloadInput(flags, { optional: true });
        let payload;
        if (rawInput) {
          payload = parseJsonStrict(rawInput, 'settings set');
        } else {
          const key = arg2 || strFlag(flags, 'key');
          const valueRaw = flags.value ?? positionals[3];
          if (!key || valueRaw === undefined) {
            throw usageError('settings set 需要 --key <键> --value <JSON或文本> 或 --file <path>');
          }
          let value = valueRaw;
          if (typeof valueRaw === 'string') {
            try {
              value = JSON.parse(valueRaw);
            } catch {
              value = valueRaw;
            }
          }
          payload = { key, value };
        }
        result = await callAction({ ...reqCtx, actionName: 'user.settings.update', payload });
      } else if (sub === 'policy') {
        const raw = parseJsonStrict(readPayloadInput(flags), 'settings policy');
        result = await callAction({ ...reqCtx, actionName: 'user.policy.update_self', payload: raw });
      } else if (sub === 'token-create') {
        const name = strFlag(flags, 'name') || arg2;
        if (!name) throw usageError('settings token-create 需要 --name <令牌名>');
        const scopesRaw = strFlag(flags, 'scopes');
        const scopes = scopesRaw ? scopesRaw.split(',').map((s) => s.trim()).filter(Boolean) : ['agent:read', 'agent:propose'];
        const payload = {
          name,
          scopes,
          allowDirectWrite: parseBoolFlag(flags['direct-write'], false),
        };
        result = await callAction({ ...reqCtx, actionName: 'user.token.create', payload });
      } else if (sub === 'token-revoke') {
        const tokenId = arg2 || strFlag(flags, 'id', 'token-id');
        if (!tokenId) throw usageError('settings token-revoke 需要令牌 ID');
        result = await callAction({ ...reqCtx, actionName: 'user.token.revoke', payload: { tokenId } });
      } else {
        throw usageError('settings 仅支持 get / set / policy / token-create / token-revoke');
      }
    } else if (cmd === 'context') {
      const id = strFlag(flags, 'id') || (sub && !sub.startsWith('--') ? sub : '');
      const q = strFlag(flags, 'q', 'query') || '';
      const qs = new URLSearchParams();
      if (id) qs.set('id', id);
      if (q) qs.set('q', q);
      if (numFlag(flags, 'limit') !== undefined) qs.set('limit', String(numFlag(flags, 'limit')));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/context${suffix}`, fetchImpl });
    } else if (cmd === 'impact') {
      const hasInput = (typeof flags.file === 'string' && Boolean(flags.file)) || Boolean(flags.stdin);
      const raw = hasInput ? parseJsonStrict(readPayloadInput(flags), 'impact') : {};
      const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const action = strFlag(flags, 'action') || rawObj.action || rawObj.actionName || 'task.update';
      const basePayload =
        rawObj.payload && typeof rawObj.payload === 'object' && !Array.isArray(rawObj.payload)
          ? { ...rawObj.payload }
          : { ...rawObj };
      if (strFlag(flags, 'id')) basePayload.id = strFlag(flags, 'id');
      if (strFlag(flags, 'project', 'project-id')) {
        basePayload.projectId = strFlag(flags, 'project', 'project-id');
      }
      if (strFlag(flags, 'due', 'due-date')) basePayload.dueDate = strFlag(flags, 'due', 'due-date');
      if (strFlag(flags, 'date', 'scheduled-date')) {
        basePayload.scheduledDate = strFlag(flags, 'date', 'scheduled-date');
      }
      if (strFlag(flags, 'start', 'start-time')) {
        basePayload.scheduledStart = strFlag(flags, 'start', 'start-time');
      }
      if (strFlag(flags, 'end', 'end-time')) {
        basePayload.scheduledEnd = strFlag(flags, 'end', 'end-time');
      }
      if (strFlag(flags, 'priority')) basePayload.priority = strFlag(flags, 'priority');
      if (numFlag(flags, 'days') !== undefined) basePayload.days = numFlag(flags, 'days');
      result = await apiRequest({
        baseUrl,
        token,
        actor,
        method: 'POST',
        path: '/api/agent/impact',
        body: { action, payload: basePayload },
        fetchImpl,
      });
    } else if (cmd === 'brief') {
      const projectId = sub || strFlag(flags, 'project', 'project-id', 'id');
      if (!projectId) throw usageError('brief 命令需要项目 ID，如 wb brief <projectId>');
      const qs = new URLSearchParams();
      if (numFlag(flags, 'days') !== undefined) qs.set('days', String(numFlag(flags, 'days')));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({
        baseUrl,
        token,
        actor,
        path: `/api/agent/brief/${encodeURIComponent(projectId)}${suffix}`,
        fetchImpl,
      });
      const fmt = (strFlag(flags, 'format') || '').toLowerCase();
      if (fmt === 'text' && result?.brief?.plainText) {
        rawTextOutput = result.brief.plainText;
      } else if ((fmt === 'markdown' || fmt === 'md') && result?.brief?.markdown) {
        rawTextOutput = result.brief.markdown;
      }
    } else if (cmd === 'triage') {
      const qs = new URLSearchParams();
      if (numFlag(flags, 'limit') !== undefined) qs.set('limit', String(numFlag(flags, 'limit')));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/triage${suffix}`, fetchImpl });
    } else if (cmd === 'digest') {
      const qs = new URLSearchParams();
      if (strFlag(flags, 'mode')) qs.set('mode', strFlag(flags, 'mode'));
      if (strFlag(flags, 'date')) qs.set('date', strFlag(flags, 'date'));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/digest${suffix}`, fetchImpl });
    } else if (cmd === 'propose') {
      const actionFlag = typeof flags.action === 'string' && flags.action ? flags.action : '';
      const hasInput = (typeof flags.file === 'string' && Boolean(flags.file)) || Boolean(flags.stdin);
      if (flags.file === true) throw usageError('--file 需要提供文件路径');
      let raw = {};
      if (hasInput) {
        raw = parseJsonStrict(readPayloadInput(flags), 'propose');
      } else if (!actionFlag) {
        throw usageError('请通过 --file <path> 或 --stdin 提供输入内容（或使用 --action <动作名>）');
      }
      const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const projectIdFlag =
        typeof flags['project-id'] === 'string'
          ? flags['project-id']
          : typeof flags.project === 'string'
            ? flags.project
            : '';
      const projectId =
        projectIdFlag || (typeof rawObj.projectId === 'string' ? rawObj.projectId : '');
      const summary =
        typeof flags.summary === 'string'
          ? flags.summary
          : typeof rawObj.summary === 'string'
            ? rawObj.summary
            : '';
      let suggestions;
      if (Array.isArray(raw)) {
        suggestions = raw;
      } else if (Array.isArray(rawObj.suggestions)) {
        suggestions = rawObj.suggestions;
      } else if (actionFlag) {
        const payload =
          rawObj.payload && typeof rawObj.payload === 'object' && !Array.isArray(rawObj.payload)
            ? rawObj.payload
            : rawObj.input && typeof rawObj.input === 'object' && !Array.isArray(rawObj.input)
              ? rawObj.input
              : raw;
        suggestions = [
          {
            targetAction: actionFlag,
            payload,
            summaryZh:
              (typeof flags.summary === 'string' && flags.summary) ||
              rawObj.summaryZh ||
              rawObj.summary ||
              '',
            projectId: projectId || undefined,
          },
        ];
      } else if (rawObj.targetAction || rawObj.action) {
        suggestions = [rawObj];
      } else {
        throw usageError('propose 输入必须是 suggestions 数组、包含 suggestions 的对象，或配合 --action <动作名>');
      }
      result = await apiRequest({
        baseUrl,
        token,
        actor,
        method: 'POST',
        path: '/api/agent/propose',
        body: {
          projectId,
          summary,
          actor,
          dryRun: Boolean(flags['dry-run']) || Boolean(rawObj.dryRun),
          suggestions,
        },
        fetchImpl,
      });
    } else if (cmd === 'apply') {
      const raw = parseJsonStrict(readPayloadInput(flags), 'apply');
      const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const actionFlag = typeof flags.action === 'string' && flags.action ? flags.action : '';
      const baseVersionRaw =
        flags['base-version'] !== undefined
          ? Number(flags['base-version'])
          : flags['base-revision'] !== undefined
            ? Number(flags['base-revision'])
            : (rawObj.baseVersion ?? rawObj.baseRevision);
      const idempotencyKey =
        typeof flags['idempotency-key'] === 'string' && flags['idempotency-key']
          ? flags['idempotency-key']
          : typeof rawObj.idempotencyKey === 'string'
            ? rawObj.idempotencyKey
            : undefined;
      const dryRun = Boolean(flags['dry-run']) || Boolean(rawObj.dryRun);
      if (actionFlag) {
        const payload =
          rawObj.payload && typeof rawObj.payload === 'object' && !Array.isArray(rawObj.payload)
            ? rawObj.payload
            : rawObj.input && typeof rawObj.input === 'object' && !Array.isArray(rawObj.input)
              ? rawObj.input
              : raw;
        result = await apiRequest({
          baseUrl,
          token,
          actor,
          method: 'POST',
          path: `/api/actions/${encodeURIComponent(actionFlag)}`,
          body: {
            via: 'cli',
            payload,
            ...(Number.isSafeInteger(baseVersionRaw) ? { baseVersion: baseVersionRaw } : {}),
            ...(idempotencyKey ? { idempotencyKey } : {}),
            dryRun,
          },
          fetchImpl,
        });
      } else {
        result = await apiRequest({
          baseUrl,
          token,
          actor,
          method: 'POST',
          path: '/api/agent/apply',
          body: {
            ...rawObj,
            ...(Number.isSafeInteger(baseVersionRaw) ? { baseVersion: baseVersionRaw } : {}),
            ...(idempotencyKey ? { idempotencyKey } : {}),
            actor,
            dryRun,
          },
          fetchImpl,
        });
      }
    } else if (cmd === 'undo') {
      const batchId =
        typeof flags['batch-id'] === 'string' && flags['batch-id']
          ? flags['batch-id']
          : typeof flags.batch === 'string' && flags.batch
            ? flags.batch
            : typeof flags['change-id'] === 'string' && flags['change-id']
              ? flags['change-id']
              : sub;
      result = await callAction({
        ...reqCtx,
        actionName: 'inbox.undo',
        payload: batchId ? { batchId } : {},
      });
    } else if (cmd === 'doc') {
      const projectId =
        typeof flags.project === 'string'
          ? flags.project
          : typeof flags['project-id'] === 'string'
            ? flags['project-id']
            : '';
      const taskId =
        typeof flags.task === 'string'
          ? flags.task
          : typeof flags['task-id'] === 'string'
            ? flags['task-id']
            : '';
      if (!projectId) {
        throw usageError('doc 命令需要 --project <id>');
      }
      if (sub === 'get') {
        const qs = new URLSearchParams({ projectId });
        if (taskId) qs.set('taskId', taskId);
        result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/doc?${qs.toString()}`, fetchImpl });
      } else if (sub === 'put') {
        const baseVersion = Number(flags['base-version']);
        if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) {
          throw usageError('doc put 需要合法的 --base-version <非负整数>');
        }
        const markdown = readPayloadInput(flags);
        result = await apiRequest({
          baseUrl,
          token,
          actor,
          method: 'POST',
          path: '/api/agent/doc',
          body: {
            projectId,
            taskId,
            baseVersion,
            markdown,
            dryRun: Boolean(flags['dry-run']),
          },
          fetchImpl,
        });
      } else {
        throw usageError('doc 仅支持 get 或 put 子命令');
      }
    } else if (cmd === 'export') {
      const format = String(flags.format || 'json').toLowerCase();
      const bundle = await apiRequest({
        baseUrl,
        token,
        actor,
        path: `/api/agent/export?format=${encodeURIComponent(format)}`,
        fetchImpl,
      });
      if (typeof flags.out === 'string' && flags.out) {
        const outTarget = resolve(flags.out);
        if (format === 'markdown') {
          mkdirSync(outTarget, { recursive: true });
          for (const file of bundle.files || []) {
            const dest = join(outTarget, file.path);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, file.content, 'utf8');
          }
          result = { ok: true, format, outDir: outTarget, fileCount: (bundle.files || []).length };
        } else {
          mkdirSync(dirname(outTarget), { recursive: true });
          writeFileSync(outTarget, JSON.stringify(bundle, null, 2), 'utf8');
          result = { ok: true, format, outFile: outTarget, counts: bundle.counts };
        }
      } else {
        result = bundle;
      }
    } else if (cmd === 'import') {
      const rawText = readPayloadInput(flags);
      const inferredFormat =
        typeof flags.format === 'string'
          ? flags.format.toLowerCase()
          : typeof flags.file === 'string' && /\.csv$/i.test(flags.file)
            ? 'csv'
            : 'json';
      const mode = String(flags.mode || 'propose').toLowerCase();
      const strategy = String(flags.strategy || 'skip').toLowerCase();
      const body =
        inferredFormat === 'csv'
          ? {
              format: 'csv',
              kind: String(flags.kind || 'projects'),
              text: rawText,
              mode,
              strategy,
              dryRun: Boolean(flags['dry-run']),
            }
          : {
              format: 'json',
              payload: parseJsonStrict(rawText, 'import'),
              mode,
              strategy,
              dryRun: Boolean(flags['dry-run']),
            };
      result = await apiRequest({ baseUrl, token, actor, method: 'POST', path: '/api/agent/import', body, fetchImpl });
    } else {
      throw usageError(`未知命令：${cmd}（运行 wb help 查看用法）`);
    }

    if (rawTextOutput !== null) {
      stdout.write(`${rawTextOutput}\n`);
    } else {
      stdout.write(human ? `${formatHuman(cmd, result, sub)}\n` : `${JSON.stringify(result, null, 2)}\n`);
    }
    return EXIT.OK;
  } catch (error) {
    const code = Number.isInteger(error?.exitCode) ? error.exitCode : EXIT.SERVER;
    const payload = {
      ok: false,
      error: {
        code:
          error?.apiCode ||
          (code === EXIT.USAGE
            ? 'usage_error'
            : code === EXIT.AUTH
              ? 'auth_error'
              : code === EXIT.CONFLICT
                ? 'conflict'
                : 'server_error'),
        message: error?.message || String(error),
        ...(error?.httpStatus ? { httpStatus: error.httpStatus } : {}),
      },
    };
    stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    return code;
  }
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
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
