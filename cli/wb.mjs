#!/usr/bin/env node
/**
 * Agent-Friendly CLI for Personal Workbench (zero external dependencies, Node 22+).
 * Default output: structured JSON. Pass --human for readable summary.
 * Exit codes: 0=ok, 2=usage/validation, 3=auth/forbidden, 4=conflict, 5=network/server.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT = Object.freeze({
  OK: 0,
  USAGE: 2,
  AUTH: 3,
  CONFLICT: 4,
  SERVER: 5,
});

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
    let key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (key === 'token') {
      const err = new Error('禁止通过命令行明文 --token 传入令牌，请改用环境变量 WB_TOKEN 或 --token-file <path>');
      err.exitCode = EXIT.USAGE;
      throw err;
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
  if (typeof flags['token-file'] === 'string' && flags['token-file']) {
    return readFileSync(resolve(flags['token-file']), 'utf8').trim();
  }
  if (typeof env.WB_TOKEN === 'string' && env.WB_TOKEN.trim()) {
    return env.WB_TOKEN.trim();
  }
  return '';
}

function readPayloadInput(flags) {
  if (typeof flags.file === 'string' && flags.file) {
    return readFileSync(resolve(flags.file), 'utf8');
  }
  if (flags.stdin) {
    return readFileSync(0, 'utf8');
  }
  const err = new Error('请通过 --file <path> 或 --stdin 提供输入内容');
  err.exitCode = EXIT.USAGE;
  throw err;
}

function parseJsonStrict(text, label = 'input') {
  try {
    return JSON.parse(text);
  } catch (error) {
    const err = new Error(`${label} 不是合法 JSON：${error.message}`);
    err.exitCode = EXIT.USAGE;
    throw err;
  }
}

function statusToExitCode(status) {
  if (status === 401 || status === 403) return EXIT.AUTH;
  if (status === 409) return EXIT.CONFLICT;
  if (status >= 400 && status < 500) return EXIT.USAGE;
  return EXIT.SERVER;
}

async function apiRequest({ baseUrl, token, actor, method = 'GET', path, body }) {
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
    res = await fetch(url, init);
  } catch (error) {
    const err = new Error(`无法连接工作台 ${url}：${error.message}`);
    err.exitCode = EXIT.SERVER;
    throw err;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const code = data?.error?.code || `http_${res.status}`;
    const message = data?.error?.message || `HTTP ${res.status}`;
    const err = new Error(message);
    err.exitCode = statusToExitCode(res.status);
    err.httpStatus = res.status;
    err.apiCode = code;
    throw err;
  }
  return data;
}

function formatHuman(command, data) {
  if (command === 'status') {
    const c = data.counts || {};
    const s = data.sentinel?.counts || {};
    return [
      `Personal Workbench v${data.version || '?'} (rev ${data.revision})`,
      `项目: ${c.projects ?? 0} | 任务: ${c.tasks ?? 0} | 随手记: ${c.notes ?? 0} | 日程: ${c.events ?? 0} | 待确认建议: ${c.pendingInbox ?? 0}`,
      `Agent 直写: ${data.directWriteEnabled ? '已开启' : '关闭（仅建议）'} | 右侧通道: ${data.channelOnline ? '在线' : '离线'}`,
      `风险哨兵: 共 ${data.sentinel?.total ?? 0} 项（逾期任务 ${s.overdueTasks ?? 0} / 跟进逾期 ${s.overdueFollowUps ?? 0} / 临期无待办 ${s.nearDueNoTasks ?? 0} / 停滞 ${s.staleProjects ?? 0}）`,
    ].join('\n');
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
      `今日概览 ${data.today} (rev ${data.revision})`,
      `- TOP3: ${(data.focus || []).length} 项`,
      `- 到期/逾期任务: ${(data.dueTasks || []).length} 项`,
      `- 等待跟进: ${(data.waitingTasks || []).length} 项`,
      `- 今日日程: ${(data.events || []).length} 项`,
      `- 风险哨兵: ${data.sentinel?.total ?? 0} 项`,
    ].join('\n');
  }
  return JSON.stringify(data, null, 2);
}

function helpText() {
  return {
    ok: true,
    usage: 'wb <command> [options]',
    env: ['WB_URL (default http://127.0.0.1:8080)', 'WB_TOKEN (Bearer agent token)', 'WB_ACTOR (optional actor label)'],
    commands: [
      'status',
      'schema',
      'actions',
      'action <name> (--file path | --stdin) [--base-revision N] [--dry-run]',
      'today',
      'stale [--stale-days N] [--near-due-days N]',
      'projects [--status active|all] [--q keyword]',
      'tasks [--status open|done|waiting|all] [--project id]',
      'inbox',
      'propose (--file path | --stdin) [--project id] [--summary text] [--dry-run]',
      'apply (--file path | --stdin) [--base-revision N] [--dry-run]',
      'doc get --project id [--task id]',
      'doc put --project id [--task id] --base-version N (--file path | --stdin) [--dry-run]',
      'export [--format json|markdown] [--out path-or-dir]',
      'import --file path [--format json|csv] [--kind projects|tasks] [--mode propose|direct] [--strategy skip|overwrite] [--dry-run]',
    ],
    exitCodes: EXIT,
  };
}

export async function runCli(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const { positionals, flags } = parseArgs(argv);
    const cmd = positionals[0] || 'help';
    const sub = positionals[1] || '';
    const human = Boolean(flags.human);
    const baseUrl = String(flags.url || env.WB_URL || 'http://127.0.0.1:8080');
    const token = readToken(flags, env);
    const actor = String(flags.actor || env.WB_ACTOR || 'wb-cli');

    if (cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help) {
      const h = helpText();
      stdout.write(`${JSON.stringify(h, null, 2)}\n`);
      return EXIT.OK;
    }

    let result;
    if (cmd === 'status') {
      result = await apiRequest({ baseUrl, token, actor, path: '/api/agent/status' });
    } else if (cmd === 'schema') {
      result = await apiRequest({ baseUrl, token, actor, path: '/api/agent/schema' });
    } else if (cmd === 'actions') {
      result = await apiRequest({ baseUrl, token, actor, path: '/api/actions' });
    } else if (cmd === 'action') {
      const actionName = sub;
      if (!actionName) {
        const err = new Error('action 命令需要指定动作名，如 wb action task.postpone --file ...');
        err.exitCode = EXIT.USAGE;
        throw err;
      }
      const raw = parseJsonStrict(readPayloadInput(flags), 'action');
      const baseRevision = flags['base-revision'] !== undefined ? Number(flags['base-revision']) : raw?.baseRevision;
      const input = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.input && typeof raw.input === 'object'
        ? raw.input
        : raw;
      result = await apiRequest({
        baseUrl,
        token,
        actor,
        method: 'POST',
        path: `/api/actions/${encodeURIComponent(actionName)}`,
        body: {
          input,
          ...(Number.isSafeInteger(baseRevision) ? { baseRevision } : {}),
          dryRun: Boolean(flags['dry-run']),
        },
      });
    } else if (cmd === 'today') {
      result = await apiRequest({ baseUrl, token, actor, path: '/api/agent/today' });
    } else if (cmd === 'stale') {
      const qs = new URLSearchParams();
      if (flags['stale-days'] !== undefined) qs.set('staleDays', String(flags['stale-days']));
      if (flags['near-due-days'] !== undefined) qs.set('nearDueDays', String(flags['near-due-days']));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/stale${suffix}` });
    } else if (cmd === 'projects') {
      const qs = new URLSearchParams();
      if (flags.status) qs.set('status', String(flags.status));
      if (flags.q) qs.set('q', String(flags.q));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/projects${suffix}` });
    } else if (cmd === 'tasks') {
      const qs = new URLSearchParams();
      if (flags.status) qs.set('status', String(flags.status));
      if (flags.project) qs.set('projectId', String(flags.project));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/tasks${suffix}` });
    } else if (cmd === 'inbox') {
      result = await apiRequest({ baseUrl, token, actor, path: '/api/agent/inbox' });
    } else if (cmd === 'propose') {
      const raw = parseJsonStrict(readPayloadInput(flags), 'propose');
      const suggestions = Array.isArray(raw) ? raw : Array.isArray(raw?.suggestions) ? raw.suggestions : [raw];
      result = await apiRequest({
        baseUrl,
        token,
        actor,
        method: 'POST',
        path: '/api/agent/propose',
        body: {
          projectId: typeof flags.project === 'string' ? flags.project : (raw?.projectId || ''),
          summary: typeof flags.summary === 'string' ? flags.summary : (raw?.summary || ''),
          actor,
          dryRun: Boolean(flags['dry-run']),
          suggestions,
        },
      });
    } else if (cmd === 'apply') {
      const raw = parseJsonStrict(readPayloadInput(flags), 'apply');
      const baseRevision = flags['base-revision'] !== undefined ? Number(flags['base-revision']) : raw?.baseRevision;
      result = await apiRequest({
        baseUrl,
        token,
        actor,
        method: 'POST',
        path: '/api/agent/apply',
        body: {
          ...raw,
          ...(Number.isSafeInteger(baseRevision) ? { baseRevision } : {}),
          actor,
          dryRun: Boolean(flags['dry-run']),
        },
      });
    } else if (cmd === 'doc') {
      const projectId = typeof flags.project === 'string' ? flags.project : '';
      const taskId = typeof flags.task === 'string' ? flags.task : '';
      if (!projectId) {
        const err = new Error('doc 命令需要 --project <id>');
        err.exitCode = EXIT.USAGE;
        throw err;
      }
      if (sub === 'get') {
        const qs = new URLSearchParams({ projectId });
        if (taskId) qs.set('taskId', taskId);
        result = await apiRequest({ baseUrl, token, actor, path: `/api/agent/doc?${qs.toString()}` });
      } else if (sub === 'put') {
        const baseVersion = Number(flags['base-version']);
        if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) {
          const err = new Error('doc put 需要合法的 --base-version <非负整数>');
          err.exitCode = EXIT.USAGE;
          throw err;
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
        });
      } else {
        const err = new Error('doc 仅支持 get 或 put 子命令');
        err.exitCode = EXIT.USAGE;
        throw err;
      }
    } else if (cmd === 'export') {
      const format = String(flags.format || 'json').toLowerCase();
      const bundle = await apiRequest({ baseUrl, token, actor, path: `/api/agent/export?format=${encodeURIComponent(format)}` });
      if (typeof flags.out === 'string' && flags.out) {
        const outTarget = resolve(flags.out);
        if (format === 'markdown') {
          mkdirSync(outTarget, { recursive: true });
          for (const file of bundle.files || []) {
            if (typeof file.path !== 'string' || /[\\:\x00]/.test(file.path) || file.path.split('/').some(part => !part || part === '..' || part === '.')) throw Error('Invalid archive entry');
            const dest = join(outTarget, file.path);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, file.content, {encoding:'utf8',flag:'wx'});
          }
          result = { ok: true, format, outDir: outTarget, fileCount: (bundle.files || []).length, revision: bundle.revision };
        } else {
          mkdirSync(dirname(outTarget), { recursive: true });
          writeFileSync(outTarget, JSON.stringify(bundle, null, 2), 'utf8');
          result = { ok: true, format, outFile: outTarget, counts: bundle.counts, revision: bundle.revision };
        }
      } else {
        result = bundle;
      }
    } else if (cmd === 'import') {
      const rawText = readPayloadInput(flags);
      const inferredFormat = typeof flags.format === 'string'
        ? flags.format.toLowerCase()
        : (typeof flags.file === 'string' && /\.csv$/i.test(flags.file) ? 'csv' : 'json');
      const mode = String(flags.mode || 'propose').toLowerCase();
      const strategy = String(flags.strategy || 'skip').toLowerCase();
      const body = inferredFormat === 'csv'
        ? { format: 'csv', kind: String(flags.kind || 'projects'), text: rawText, mode, strategy, dryRun: Boolean(flags['dry-run']) }
        : { format: 'json', payload: parseJsonStrict(rawText, 'import'), mode, strategy, dryRun: Boolean(flags['dry-run']) };
      result = await apiRequest({ baseUrl, token, actor, method: 'POST', path: '/api/agent/import', body });
    } else {
      const err = new Error(`未知命令：${cmd}（运行 wb help 查看用法）`);
      err.exitCode = EXIT.USAGE;
      throw err;
    }

    stdout.write(human ? `${formatHuman(cmd, result)}\n` : `${JSON.stringify(result, null, 2)}\n`);
    return EXIT.OK;
  } catch (error) {
    const code = Number.isInteger(error?.exitCode) ? error.exitCode : EXIT.SERVER;
    const payload = {
      ok: false,
      error: {
        code: error?.apiCode || (code === EXIT.USAGE ? 'usage_error' : code === EXIT.AUTH ? 'auth_error' : code === EXIT.CONFLICT ? 'conflict' : 'server_error'),
        message: error?.message || String(error),
        ...(error?.httpStatus ? { httpStatus: error.httpStatus } : {}),
      },
    };
    stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    return code;
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
