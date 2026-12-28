import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { createApiApp } from '../src/app.js';
import type { RelayAskOptions, RelayBridge } from '../src/ai/relay-bridge.js';
import type { AuthEnv } from '../src/auth/middleware.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import {
  formatLocalYmd,
  tickPatrolEngine,
  type PatrolRunResult,
} from '../src/jobs/patrol.js';
import { isDestructiveOrSensitiveChatAction } from '../src/routes/ai.js';
import type { SseEvent } from '../src/sse/hub.js';

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function postAction(
  app: Hono<AuthEnv>,
  token: string,
  name: string,
  payload: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ via: 'web', payload }),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function postChat(
  app: Hono<AuthEnv>,
  token: string,
  body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request('http://127.0.0.1/api/ai/chat', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

function createMockRelayBridge(options: {
  online?: boolean;
  ask?: (opts: RelayAskOptions, callIndex: number) => string | Promise<string>;
}): { bridge: RelayBridge; calls: RelayAskOptions[] } {
  const calls: RelayAskOptions[] = [];
  const bridge = {
    isOnline: () => options.online ?? true,
    ask: async (opts: RelayAskOptions) => {
      const index = calls.length;
      calls.push(opts);
      if (options.ask) return await options.ask(opts, index);
      return '好的';
    },
    askTurn: async (opts: RelayAskOptions) => {
      const index = calls.length;
      calls.push(opts);
      const text = options.ask ? await options.ask(opts, index) : '好的';
      return { kind: 'text' as const, text };
    },
    getCatalog: () => ({
      defaultModel: 'mock/model',
      models: [{ id: 'mock/model', label: 'Mock' }],
      updatedAt: '',
      agent: null,
    }),
    getConnectedAgent: () => null,
    take: async () => null,
    reply: () => ({ ok: true as const }),
    updateCatalog: () => ({
      defaultModel: 'mock/model',
      models: [],
      updatedAt: '',
      agent: null,
    }),
    close: () => {},
  };
  return { bridge: bridge as unknown as RelayBridge, calls };
}

function getSystemPrompt(opts: RelayAskOptions): string {
  const first = opts.messages[0];
  return first && typeof first.content === 'string' ? first.content : '';
}

function getMessageTexts(opts: RelayAskOptions): string[] {
  return opts.messages.map((m) => {
    if (typeof m.content === 'string') return m.content;
    return m.content
      .map((part) => ('text' in part ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  });
}

function suggestionBlock(payload: unknown): string {
  return `好的，已为你处理。\n\`\`\`wb-suggestions\n${JSON.stringify(payload)}\n\`\`\``;
}

function queryBlock(payload: unknown): string {
  return `\`\`\`wb-query\n${JSON.stringify(payload)}\n\`\`\``;
}

function countPendingInbox(db: DatabaseSync, userId: string): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS c FROM inbox_suggestions WHERE user_id = ? AND status = 'pending'"
    )
    .get(userId) as { c: number };
  return Number(row.c);
}

function countChatMessages(db: DatabaseSync, userId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?')
    .get(userId) as { c: number };
  return Number(row.c);
}

interface InboxRow {
  id: string;
  action_name: string;
  status: string;
  source_json: string;
  payload_json: string;
  summary_zh: string;
}

test('Wave2 WP2.1: system prompt includes action catalog, wb-suggestions protocol, hydrated screen context, and never leaks isolated projects', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'wave2-ctx-user',
    password: 'wave2-pass-ctx',
    role: 'member',
    // Chat direct-write requires the account preference as well as the token flag.
    aiPolicy: { directWrite: true },
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'ctx-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { bridge, calls } = createMockRelayBridge({
    ask: () => '收到，已结合当前界面上下文。',
  });
  const { app } = createApiApp({ db, relayBridge: bridge });

  try {
    // Normal project + task + project doc
    const p1Res = await postAction(app, tok.plainToken, 'project.create', {
      name: '明德医院双活升级',
      client: '明德医院',
      type: '通用项目',
      aiScopePolicy: 'normal',
      progressSummary: '已完成现状调研',
      nextStep: '输出切换演练方案',
    });
    assert.equal(p1Res.status, 200);
    const p1 = (p1Res.body.data as { project: { id: string } }).project;

    const t1Res = await postAction(app, tok.plainToken, 'task.create', {
      projectId: p1.id,
      title: '梳理双活切换演练清单',
      priority: '高',
      dueDate: '2026-10-12',
    });
    assert.equal(t1Res.status, 200);
    const t1 = (t1Res.body.data as { task: { id: string; version: number } }).task;

    const docRes = await postAction(app, tok.plainToken, 'doc.save', {
      projectId: p1.id,
      markdown: '# 项目文档\n核心切换流程与回滚预案',
    });
    assert.equal(docRes.status, 200);

    // Isolated project + secret task + secret doc
    const isoRes = await postAction(app, tok.plainToken, 'project.create', {
      name: '绝密隔离项目ALPHA',
      client: '隐秘客户',
      type: '通用项目',
      aiScopePolicy: 'isolated',
      progressSummary: '绝密进展X1',
      nextStep: '绝密下一步X2',
    });
    assert.equal(isoRes.status, 200);
    const iso = (isoRes.body.data as { project: { id: string } }).project;

    const isoTRes = await postAction(app, tok.plainToken, 'task.create', {
      projectId: iso.id,
      title: '隔离项目机密任务OMEGA',
      priority: '高',
    });
    assert.equal(isoTRes.status, 200);
    const isoT = (isoTRes.body.data as { task: { id: string } }).task;

    const isoDocRes = await postAction(app, tok.plainToken, 'doc.save', {
      projectId: iso.id,
      markdown: '隔离项目绝密文档内容SECRET-DOC',
    });
    assert.equal(isoDocRes.status, 200);

    // 1) Focused task + project + calendar range hydration
    const res1 = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '帮我看看当前任务和这天的空档',
      uiContext: {
        view: 'calendar',
        subView: 'week',
        projectId: p1.id,
        focusedEntityType: 'task',
        focusedEntityId: t1.id,
        calendarRange: { from: '2026-10-10', to: '2026-10-10' },
        selectedQuote: '切换演练',
        selectedQuoteSource: {
          entityType: 'task',
          entityId: t1.id,
          projectId: p1.id,
          field: 'title',
          version: t1.version ?? 1,
        },
      },
    });
    assert.equal(res1.status, 200);
    assert.equal(calls.length, 1);

    // 1b) Sourceless selectedQuote must be neutrally rejected with zero model dispatch
    const resNoSource = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '帮我看看这段无来源引用',
      uiContext: {
        view: 'calendar',
        projectId: p1.id,
        focusedEntityType: 'task',
        focusedEntityId: t1.id,
        selectedQuote: '切换演练',
      },
    });
    assert.equal(resNoSource.status, 422);
    assert.equal(calls.length, 1);
    const prompt1 = getSystemPrompt(calls[0]!);

    // Action catalog + wb-suggestions protocol + tool query protocol
    assert.ok(prompt1.includes('【核心 Action 目录'));
    assert.ok(prompt1.includes('task.create'));
    assert.ok(prompt1.includes('task.update'));
    assert.ok(prompt1.includes('```wb-suggestions'));
    assert.ok(prompt1.includes('【只读回查工具'));
    assert.ok(prompt1.includes('直写意图规则'));

    // Hydrated project + focused task + project doc snippet
    assert.ok(prompt1.includes('明德医院双活升级'));
    assert.ok(prompt1.includes('输出切换演练方案'));
    assert.ok(prompt1.includes('核心切换流程与回滚预案'));
    assert.ok(prompt1.includes('梳理双活切换演练清单'));
    assert.ok(prompt1.includes(t1.id));
    assert.ok(prompt1.includes('用户划词引用：「切换演练」'));

    // Hydrated calendar free slots (2026-10-10 is a makeup workday, default 09:00-18:00 with lunch 12:00-13:30)
    assert.ok(prompt1.includes('日历范围 2026-10-10 至 2026-10-10'));
    assert.ok(prompt1.includes('09:00-12:00'));
    assert.ok(prompt1.includes('13:30-18:00'));

    // Isolated project content must NEVER leak into global-scope system prompt
    for (const secret of [
      '绝密隔离项目ALPHA',
      '隐秘客户',
      '绝密进展X1',
      '绝密下一步X2',
      '隔离项目机密任务OMEGA',
      '隔离项目绝密文档内容SECRET-DOC',
    ]) {
      assert.equal(prompt1.includes(secret), false, `leaked isolated content: ${secret}`);
    }

    // 2) Explicitly focusing an isolated project in global scope is privacy-blocked
    const res2 = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '这个隔离项目现在什么情况？',
      uiContext: {
        view: 'projects',
        projectId: iso.id,
        focusedEntityType: 'project',
        focusedEntityId: iso.id,
      },
    });
    assert.equal(res2.status, 200);
    assert.equal(calls.length, 2);
    const prompt2 = getSystemPrompt(calls[1]!);
    for (const secret of [
      '绝密隔离项目ALPHA',
      '隐秘客户',
      '绝密进展X1',
      '绝密下一步X2',
      '隔离项目机密任务OMEGA',
      '隔离项目绝密文档内容SECRET-DOC',
    ]) {
      assert.equal(prompt2.includes(secret), false, `leaked isolated content: ${secret}`);
    }
    assert.ok(prompt2.includes('系统已拒绝注入其详情'));

    // 3) Focusing an isolated task in global scope also never leaks
    const res3 = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '这个隔离任务呢？',
      uiContext: {
        view: 'tasks',
        focusedEntityType: 'task',
        focusedEntityId: isoT.id,
      },
    });
    assert.equal(res3.status, 200);
    assert.equal(calls.length, 3);
    const prompt3 = getSystemPrompt(calls[2]!);
    assert.equal(prompt3.includes('隔离项目机密任务OMEGA'), false);
    assert.equal(prompt3.includes('绝密隔离项目ALPHA'), false);
  } finally {
    db.close();
  }
});

test('Wave2 WP2.2: controlled read-only tool loop executes multi-round wb-query and returns toolTrace/roundsUsed', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'wave2-loop-user',
    password: 'wave2-pass-loop',
    role: 'member',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'loop-full',
    scopes: ['full'],
    allowDirectWrite: false,
  });
  const seedTok = createUserApiToken(db, {
    userId: user.id,
    name: 'loop-seed',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const replies = [
    queryBlock({ tool: 'query_tasks', args: { projectId: 'placeholder', limit: 10 } }),
    queryBlock({
      tool: 'query_calendar_free_slots',
      args: { from: '2026-10-10', to: '2026-10-10', minMinutes: 30 },
    }),
    `已查到任务并核对了工作日空档。\n\`\`\`wb-suggestions\n${JSON.stringify([
      {
        actionName: 'task.update',
        payload: { id: 'placeholder-task', priority: '高' },
        summaryZh: '提升任务优先级为高',
        intent: 'suggestion',
      },
    ])}\n\`\`\``,
  ];
  const { bridge, calls } = createMockRelayBridge({
    ask: (_opts, i) => replies[i] ?? '完成',
  });
  const { app } = createApiApp({ db, relayBridge: bridge });

  try {
    const projRes = await postAction(app, seedTok.plainToken, 'project.create', {
      name: '日志审计平台',
      type: '通用项目',
    });
    const proj = (projRes.body.data as { project: { id: string } }).project;
    const taskRes = await postAction(app, seedTok.plainToken, 'task.create', {
      projectId: proj.id,
      title: '审计日志留存任务',
      priority: '中',
    });
    const task = (taskRes.body.data as { task: { id: string } }).task;

    replies[0] = queryBlock({ tool: 'query_tasks', args: { projectId: proj.id, limit: 10 } });
    replies[2] = `已查到任务并核对了工作日空档。\n\`\`\`wb-suggestions\n${JSON.stringify([
      {
        actionName: 'task.update',
        projectId: proj.id,
        payload: { id: task.id, priority: '高' },
        summaryZh: '提升任务优先级为高',
        intent: 'suggestion',
      },
    ])}\n\`\`\``;

    const res = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '查一下日志审计项目的任务，并看看 10 月 10 日的空档',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.roundsUsed, 3);
    assert.equal(res.body.circuitBroken, false);

    const toolTrace = res.body.toolTrace as Array<{
      round: number;
      tool: string;
      ok: boolean;
      summary: string;
    }>;
    assert.equal(toolTrace.length, 2);
    assert.equal(toolTrace[0]?.round, 1);
    assert.equal(toolTrace[0]?.tool, 'query_tasks');
    assert.equal(toolTrace[0]?.ok, true);
    assert.equal(toolTrace[0]?.summary, '返回 1 个任务');
    assert.equal(toolTrace[1]?.round, 2);
    assert.equal(toolTrace[1]?.tool, 'query_calendar_free_slots');
    assert.equal(toolTrace[1]?.ok, true);
    assert.equal(toolTrace[1]?.summary, '返回 2 个空闲时段');

    const suggestions = res.body.suggestions as InboxRow[];
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0]?.action_name, 'task.update');
    assert.equal(suggestions[0]?.summary_zh, '提升任务优先级为高');
    assert.equal(
      (JSON.parse(suggestions[0]!.payload_json) as { id: string }).id,
      task.id
    );

    const reply = String(res.body.reply);
    assert.ok(reply.includes('已查到任务并核对了工作日空档'));
    assert.equal(reply.includes('wb-suggestions'), false);

    assert.equal(calls.length, 3);
    const round1Feedback = getMessageTexts(calls[1]!).find((t) =>
      t.includes('[系统只读回查结果 第 1 轮]')
    );
    assert.ok(round1Feedback);
    assert.ok(round1Feedback.includes('审计日志留存任务'));
    assert.ok(round1Feedback.includes('"total":1'));

    const round2Feedback = getMessageTexts(calls[2]!).find((t) =>
      t.includes('[系统只读回查结果 第 2 轮]')
    );
    assert.ok(round2Feedback);
    assert.ok(round2Feedback.includes('"start":"09:00"'));
    assert.ok(round2Feedback.includes('"end":"12:00"'));
    assert.ok(round2Feedback.includes('"start":"13:30"'));
    assert.ok(round2Feedback.includes('"end":"18:00"'));

    // Both user + assistant rows persisted only after successful loop
    const rows = db
      .prepare('SELECT role, content FROM chat_messages WHERE user_id = ? ORDER BY id ASC')
      .all(user.id) as Array<{ role: string; content: string }>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.role, 'user');
    assert.equal(rows[1]?.role, 'assistant');
    assert.equal(rows[1]?.content.includes('wb-suggestions'), false);
  } finally {
    db.close();
  }
});

test('Wave2 WP2.2: controlled tool loop circuit-breaks at 4 rounds and never exceeds maxRounds', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'wave2-breaker-user',
    password: 'wave2-pass-breaker',
    role: 'member',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'breaker-full',
    scopes: ['full'],
    allowDirectWrite: false,
  });
  const { bridge, calls } = createMockRelayBridge({
    ask: () => queryBlock({ tool: 'query_tasks', args: { limit: 5 } }),
  });
  const { app } = createApiApp({ db, relayBridge: bridge });

  try {
    const res = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '一直查询任务',
    });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 4);
    assert.equal(res.body.roundsUsed, 4);
    assert.equal(res.body.circuitBroken, true);
    const toolTrace = res.body.toolTrace as Array<{ round: number; tool: string }>;
    assert.equal(toolTrace.length, 3);
    assert.deepEqual(
      toolTrace.map((t) => t.round),
      [1, 2, 3]
    );
    assert.ok(String(res.body.reply).includes('4 轮'));
  } finally {
    db.close();
  }
});

test('Wave2 WP2.2: read-only tool whitelist rejects isolated project detail and disallowed shell tool', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'wave2-toolsec-user',
    password: 'wave2-pass-toolsec',
    role: 'member',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'toolsec-full',
    scopes: ['full'],
    allowDirectWrite: false,
  });
  const seedTok = createUserApiToken(db, {
    userId: user.id,
    name: 'toolsec-seed',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  let isolatedId = '';
  const { bridge, calls } = createMockRelayBridge({
    ask: (_opts, i) => {
      if (i === 0) {
        return queryBlock([
          { tool: 'query_project_detail', args: { projectId: isolatedId } },
          { tool: 'run_shell', args: { cmd: 'cat /etc/passwd' } },
        ]);
      }
      return '无法查看隔离项目，也不会执行系统命令。';
    },
  });
  const { app } = createApiApp({ db, relayBridge: bridge });

  try {
    const isoRes = await postAction(app, seedTok.plainToken, 'project.create', {
      name: '工具隔离秘密项目',
      aiScopePolicy: 'isolated',
    });
    const iso = (isoRes.body.data as { project: { id: string } }).project;
    isolatedId = iso.id;
    await postAction(app, seedTok.plainToken, 'task.create', {
      projectId: iso.id,
      title: '工具隔离秘密任务',
    });
    await postAction(app, seedTok.plainToken, 'doc.save', {
      projectId: iso.id,
      markdown: '工具隔离秘密文档内容',
    });

    const res = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '帮我看看这个项目和服务器目录',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.roundsUsed, 2);
    assert.equal(res.body.circuitBroken, false);
    const toolTrace = res.body.toolTrace as Array<{
      tool: string;
      ok: boolean;
      summary: string;
    }>;
    assert.equal(toolTrace.length, 2);
    assert.equal(toolTrace[0]?.tool, 'query_project_detail');
    assert.equal(toolTrace[0]?.ok, false);
    assert.equal(toolTrace[0]?.summary, '执行失败：not_found_or_isolated');
    assert.equal(toolTrace[1]?.tool, 'run_shell');
    assert.equal(toolTrace[1]?.ok, false);
    assert.equal(toolTrace[1]?.summary, '执行失败：tool_not_allowed');

    assert.equal(calls.length, 2);
    const feedback = getMessageTexts(calls[1]!).find((t) =>
      t.includes('[系统只读回查结果 第 1 轮]')
    );
    assert.ok(feedback);
    assert.ok(feedback.includes('"error":"not_found_or_isolated"'));
    assert.ok(feedback.includes('"project":null'));
    assert.ok(feedback.includes('"tasks":[]'));
    assert.ok(feedback.includes('"error":"tool_not_allowed"'));
    assert.equal(feedback.includes('工具隔离秘密项目'), false);
    assert.equal(feedback.includes('工具隔离秘密任务'), false);
    assert.equal(feedback.includes('工具隔离秘密文档内容'), false);
  } finally {
    db.close();
  }
});

test('Wave2 WP2.3: dual-track write gate applies explicit non-destructive commands, falls back to inbox on failure, and undo reverts', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'wave2-write-user',
    password: 'wave2-pass-write',
    role: 'member',
    // Chat direct-write requires the account preference as well as the token flag.
    aiPolicy: { directWrite: true },
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'write-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const scripted: string[] = [];
  const { bridge, calls } = createMockRelayBridge({
    ask: (_opts, i) => scripted[i] ?? '完成',
  });
  const { app } = createApiApp({ db, relayBridge: bridge });

  try {
    const projRes = await postAction(app, tok.plainToken, 'project.create', {
      name: '直写测试项目',
      type: '通用项目',
    });
    const proj = (projRes.body.data as { project: { id: string } }).project;

    // 1) Per-item explicit_command -> direct task.create + undoable batch
    scripted.push(
      suggestionBlock([
        {
          actionName: 'task.create',
          projectId: proj.id,
          payload: { title: 'AI 直写创建的任务', priority: '高', projectId: proj.id },
          summaryZh: '创建任务：AI 直写创建的任务',
          intent: 'explicit_command',
        },
      ])
    );
    const res1 = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '帮我创建任务：AI 直写创建的任务',
      allowDirectApply: true,
    });
    assert.equal(res1.status, 200);
    const receipts1 = res1.body.appliedReceipts as Array<{
      batchId?: string;
      actionName: string;
      summaryZh: string;
      data: { task: { id: string; title: string; project_id: string } };
    }>;
    assert.equal(receipts1.length, 1);
    assert.equal(receipts1[0]?.actionName, 'task.create');
    assert.equal(receipts1[0]?.summaryZh, '创建任务：AI 直写创建的任务');
    assert.ok(receipts1[0]?.batchId);
    assert.equal(receipts1[0]?.data.task.title, 'AI 直写创建的任务');
    assert.equal(receipts1[0]?.data.task.project_id, proj.id);
    assert.equal((res1.body.suggestions as unknown[]).length, 0);

    const createdTaskId = receipts1[0]!.data.task.id;
    const rowAfterCreate = db
      .prepare('SELECT id, title FROM tasks WHERE id = ?')
      .get(createdTaskId) as { id: string; title: string } | undefined;
    assert.ok(rowAfterCreate);
    assert.equal(rowAfterCreate.title, 'AI 直写创建的任务');
    assert.equal(countPendingInbox(db, user.id), 0);

    const undo1 = await postAction(app, tok.plainToken, 'inbox.undo', {
      batchId: receipts1[0]!.batchId,
    });
    assert.equal(undo1.status, 200);
    assert.equal(
      db.prepare('SELECT id FROM tasks WHERE id = ?').get(createdTaskId),
      undefined
    );

    // 2) Top-level { intent, suggestions } shape also preserves explicit_command
    scripted.push(
      suggestionBlock({
        intent: 'explicit_command',
        suggestions: [
          {
            actionName: 'task.create',
            payload: { title: '顶层意图直写任务' },
            summaryZh: '创建顶层意图任务',
          },
        ],
      })
    );
    const res2 = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '创建顶层意图直写任务',
      allowDirectApply: true,
    });
    assert.equal(res2.status, 200);
    const receipts2 = res2.body.appliedReceipts as Array<{
      batchId?: string;
      actionName: string;
      data: { task: { id: string; title: string } };
    }>;
    assert.equal(receipts2.length, 1);
    assert.equal(receipts2[0]?.actionName, 'task.create');
    assert.equal(receipts2[0]?.data.task.title, '顶层意图直写任务');
    const rowTop = db
      .prepare('SELECT id FROM tasks WHERE id = ?')
      .get(receipts2[0]!.data.task.id);
    assert.ok(rowTop);
    const undo2 = await postAction(app, tok.plainToken, 'inbox.undo', {
      batchId: receipts2[0]!.batchId,
    });
    assert.equal(undo2.status, 200);

    // 3) Direct write failure with hallucinated ID is safely blocked from entering inbox (never pushes a guaranteed-to-fail card)
    scripted.push(
      suggestionBlock([
        {
          actionName: 'task.update',
          payload: { id: 'tsk_missing_wave2', priority: '高' },
          summaryZh: '更新不存在的任务',
          intent: 'explicit_command',
        },
      ])
    );
    const res3 = await postChat(app, tok.plainToken, {
      scopeId: 'global',
      message: '把不存在任务设为高优',
    });
    assert.equal(res3.status, 200);
    assert.equal((res3.body.appliedReceipts as unknown[]).length, 0);
    const fallbackSuggestions = res3.body.suggestions as InboxRow[];
    assert.equal(fallbackSuggestions.length, 0);
    assert.equal(countPendingInbox(db, user.id), 0);
    assert.ok(getSystemPrompt(calls[0]!).includes('直写意图规则'));
  } finally {
    db.close();
  }
});

test('Wave2 WP2.3: destructive/sensitive actions stay pending even with allowDirectWrite=true, and allowDirectWrite=false forces inbox', async () => {
  assert.equal(isDestructiveOrSensitiveChatAction('project.delete'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('project.archive'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('task.delete'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('event.delete'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('note.delete'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('admin.user.create'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('user.token.create'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('user.policy.update_self'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('inbox.confirm'), true);
  assert.equal(isDestructiveOrSensitiveChatAction('task.create'), false);
  assert.equal(isDestructiveOrSensitiveChatAction('task.update'), false);
  assert.equal(isDestructiveOrSensitiveChatAction('project.update'), false);

  // Part A: destructive task.delete forced into pending inbox even with allowDirectWrite=true
  {
    const db = openDatabase(':memory:', { initSchema: true });
    const user = createUser(db, {
      username: 'wave2-destructive-user',
      password: 'wave2-pass-destructive',
      role: 'member',
    });
    const tok = createUserApiToken(db, {
      userId: user.id,
      name: 'destructive-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const { bridge } = createMockRelayBridge({
      ask: () =>
        suggestionBlock([
          {
            actionName: 'task.delete',
            payload: { id: 'placeholder' },
            summaryZh: '删除任务',
            intent: 'explicit_command',
          },
        ]),
    });
    const { app } = createApiApp({ db, relayBridge: bridge });
    try {
      const taskRes = await postAction(app, tok.plainToken, 'task.create', {
        title: '不可被 AI 直接删除的任务',
      });
      const task = (taskRes.body.data as { task: { id: string } }).task;

      // Rebuild mock with the real task id
      const second = createMockRelayBridge({
        ask: () =>
          suggestionBlock([
            {
              actionName: 'task.delete',
              payload: { id: task.id },
              summaryZh: '删除任务',
              intent: 'explicit_command',
            },
          ]),
      });
      const secondApp = createApiApp({ db, relayBridge: second.bridge });
      const res = await postChat(secondApp.app, tok.plainToken, {
        scopeId: 'global',
        message: `删除任务 ${task.id}`,
      });
      assert.equal(res.status, 200);
      assert.equal((res.body.appliedReceipts as unknown[]).length, 0);
      const suggestions = res.body.suggestions as InboxRow[];
      assert.equal(suggestions.length, 1);
      assert.equal(suggestions[0]?.action_name, 'task.delete');
      assert.ok(
        db.prepare('SELECT id FROM tasks WHERE id = ?').get(task.id),
        'task must NOT be deleted when intent is destructive'
      );
      assert.equal(countPendingInbox(db, user.id), 1);
    } finally {
      db.close();
    }
  }

  // Part B: allowDirectWrite=false forces explicit_command into pending inbox
  {
    const db = openDatabase(':memory:', { initSchema: true });
    const user = createUser(db, {
      username: 'wave2-nodirect-user',
      password: 'wave2-pass-nodirect',
      role: 'member',
    });
    const tok = createUserApiToken(db, {
      userId: user.id,
      name: 'nodirect-full',
      scopes: ['full'],
      allowDirectWrite: false,
    });
    const { bridge, calls } = createMockRelayBridge({
      ask: () =>
        suggestionBlock([
          {
            actionName: 'task.create',
            payload: { title: '未授权直写任务' },
            summaryZh: '创建未授权任务',
            intent: 'explicit_command',
          },
        ]),
    });
    const { app } = createApiApp({ db, relayBridge: bridge });
    try {
      const res = await postChat(app, tok.plainToken, {
        scopeId: 'global',
        message: '创建未授权直写任务',
      });
      assert.equal(res.status, 200);
      assert.equal((res.body.appliedReceipts as unknown[]).length, 0);
      const suggestions = res.body.suggestions as InboxRow[];
      assert.equal(suggestions.length, 1);
      assert.equal(suggestions[0]?.action_name, 'task.create');
      const row = db
        .prepare('SELECT id FROM tasks WHERE title = ?')
        .get('未授权直写任务');
      assert.equal(row, undefined);
      assert.equal(countPendingInbox(db, user.id), 1);
      assert.ok(getSystemPrompt(calls[0]!).includes('当前未授权直写'));
    } finally {
      db.close();
    }
  }
});

test('Wave2 WP2.3: POST /api/ai/smart-schedule and /api/ai/top3-fill create deduped pending proposals respecting work slots and isolation', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'wave2-sched-user',
    password: 'wave2-pass-sched',
    role: 'member',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'sched-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { bridge } = createMockRelayBridge({ ask: () => 'ok' });
  const { app } = createApiApp({ db, relayBridge: bridge });

  try {
    const p1Res = await postAction(app, tok.plainToken, 'project.create', {
      name: '智能排期项目',
      type: '通用项目',
    });
    const p1 = (p1Res.body.data as { project: { id: string } }).project;
    const isoRes = await postAction(app, tok.plainToken, 'project.create', {
      name: '隔离排期项目',
      aiScopePolicy: 'isolated',
    });
    const iso = (isoRes.body.data as { project: { id: string } }).project;

    const taskARes = await postAction(app, tok.plainToken, 'task.create', {
      projectId: p1.id,
      title: '高优待排期任务A',
      priority: '高',
      dueDate: '2026-10-10',
    });
    const taskA = (taskARes.body.data as { task: { id: string } }).task;
    const taskBRes = await postAction(app, tok.plainToken, 'task.create', {
      projectId: p1.id,
      title: '中优待排期任务B',
      priority: '中',
      dueDate: '2026-10-11',
    });
    const taskB = (taskBRes.body.data as { task: { id: string } }).task;
    const taskCRes = await postAction(app, tok.plainToken, 'task.create', {
      projectId: p1.id,
      title: '低优待排期任务C',
      priority: '低',
      dueDate: '2026-10-12',
    });
    const taskC = (taskCRes.body.data as { task: { id: string } }).task;
    const taskDRes = await postAction(app, tok.plainToken, 'task.create', {
      projectId: p1.id,
      title: '已排期任务D',
      priority: '高',
      scheduledDate: '2026-10-09',
      scheduledStart: '09:00',
      scheduledEnd: '10:00',
    });
    assert.equal(taskDRes.status, 200);
    const isoTaskRes = await postAction(app, tok.plainToken, 'task.create', {
      projectId: iso.id,
      title: '隔离项目机密任务',
      priority: '高',
      dueDate: '2026-10-09',
    });
    const isoTask = (isoTaskRes.body.data as { task: { id: string } }).task;

    // --- Smart schedule: 2026-10-10 makeup workday, default 09:00-18:00 with lunch 12:00-13:30
    const schedRes = await app.request('http://127.0.0.1/api/ai/smart-schedule', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ from: '2026-10-10', days: 1, maxTasks: 5 }),
    });
    assert.equal(schedRes.status, 200);
    const schedBody = (await schedRes.json()) as {
      ok: boolean;
      createdCount: number;
      suggestions: InboxRow[];
      summaryZh: string;
    };
    assert.equal(schedBody.ok, true);
    assert.equal(schedBody.createdCount, 3);
    assert.equal(schedBody.summaryZh, '已生成 3 条智能排期建议，请在待确认建议中查看');
    assert.equal(schedBody.suggestions.length, 3);

    const schedPayloads = schedBody.suggestions.map((s) => {
      assert.equal(s.action_name, 'task.schedule_block');
      const source = JSON.parse(s.source_json) as { via?: string };
      assert.equal(source.via, 'smart_schedule');
      return JSON.parse(s.payload_json) as {
        id: string;
        scheduledDate: string;
        scheduledStart: string;
        scheduledEnd: string;
      };
    });
    const byId = new Map(schedPayloads.map((p) => [p.id, p]));
    assert.deepEqual(byId.get(taskA.id), {
      id: taskA.id,
      scheduledDate: '2026-10-10',
      scheduledStart: '09:00',
      scheduledEnd: '10:00',
    });
    assert.deepEqual(byId.get(taskB.id), {
      id: taskB.id,
      scheduledDate: '2026-10-10',
      scheduledStart: '10:00',
      scheduledEnd: '10:45',
    });
    assert.deepEqual(byId.get(taskC.id), {
      id: taskC.id,
      scheduledDate: '2026-10-10',
      scheduledStart: '10:45',
      scheduledEnd: '11:15',
    });
    assert.equal(byId.has(isoTask.id), false);
    for (const p of schedPayloads) {
      assert.ok(
        !(p.scheduledStart < '13:30' && p.scheduledEnd > '12:00'),
        `scheduled slot ${p.scheduledStart}-${p.scheduledEnd} overlaps lunch break`
      );
    }

    // Second identical call is deduped by pending inbox fingerprints
    const schedAgain = await app.request('http://127.0.0.1/api/ai/smart-schedule', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ from: '2026-10-10', days: 1, maxTasks: 5 }),
    });
    assert.equal(schedAgain.status, 200);
    const schedAgainBody = (await schedAgain.json()) as {
      createdCount: number;
      suggestions: InboxRow[];
      summaryZh: string;
      statusReason: string;
      existingPendingCount: number;
      existingRoundId: string | null;
    };
    assert.equal(schedAgainBody.createdCount, 0);
    assert.equal(schedAgainBody.suggestions.length, 0);
    assert.equal(schedAgainBody.statusReason, 'existing_pending');
    assert.equal(schedAgainBody.existingPendingCount, 3);
    assert.ok(schedAgainBody.existingRoundId);
    assert.equal(schedAgainBody.summaryZh, '已有 3 条排期建议待你确认');

    // --- TOP 3 fill
    const top3Res = await app.request('http://127.0.0.1/api/ai/top3-fill', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ date: '2026-10-10' }),
    });
    assert.equal(top3Res.status, 200);
    const top3Body = (await top3Res.json()) as {
      ok: boolean;
      createdCount: number;
      suggestions: InboxRow[];
      summaryZh: string;
    };
    assert.equal(top3Body.ok, true);
    assert.equal(top3Body.createdCount, 3);
    assert.equal(top3Body.summaryZh, '已生成 3 条今日 TOP 3 补位建议');
    const top3Payloads = top3Body.suggestions.map((s) => {
      assert.equal(s.action_name, 'task.set_top3');
      const source = JSON.parse(s.source_json) as { via?: string };
      assert.equal(source.via, 'top3_fill');
      return JSON.parse(s.payload_json) as { id: string; date: string; pinned: boolean };
    });
    assert.deepEqual(
      top3Payloads.map((p) => p.id),
      [taskA.id, taskB.id, taskC.id]
    );
    for (const p of top3Payloads) {
      assert.equal(p.date, '2026-10-10');
      assert.equal(p.pinned, true);
      assert.notEqual(p.id, isoTask.id);
    }

    // Pin those 3 tasks -> TOP 3 is full -> no new suggestions
    for (const p of top3Payloads) {
      const pinRes = await postAction(app, tok.plainToken, 'task.set_top3', {
        id: p.id,
        date: '2026-10-10',
        pinned: true,
      });
      assert.equal(pinRes.status, 200);
    }
    // Clear pending top3 suggestions to verify the genuine "TOP 3 full" branch.
    for (const s of top3Body.suggestions) {
      const ign = await postAction(app, tok.plainToken, 'inbox.ignore', { id: s.id });
      assert.equal(ign.status, 200);
    }
    const top3FullRes = await app.request('http://127.0.0.1/api/ai/top3-fill', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ date: '2026-10-10' }),
    });
    assert.equal(top3FullRes.status, 200);
    const top3FullBody = (await top3FullRes.json()) as {
      createdCount: number;
      suggestions: InboxRow[];
      summaryZh: string;
      statusReason: string;
      existingPendingCount: number;
      existingRoundId: string | null;
    };
    assert.equal(top3FullBody.createdCount, 0);
    assert.equal(top3FullBody.suggestions.length, 0);
    assert.equal(top3FullBody.statusReason, 'top3_full');
    assert.equal(top3FullBody.existingPendingCount, 0);
    assert.equal(top3FullBody.existingRoundId, null);
    assert.equal(top3FullBody.summaryZh, '今日 TOP 3 已满，无需补位');
  } finally {
    db.close();
  }
});

test('Wave2 WP2.4: workday patrol engine honors holidays/weekends/makeup days, is idempotent, saves EOD draft, broadcasts SSE, and exposes status/run/prefs routes', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'wave2-patrol-user',
    password: 'wave2-pass-patrol',
    role: 'member',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'patrol-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app, actionEngine, sseHub } = createApiApp({ db });
  const sseEvents: SseEvent[] = [];
  const unsubscribe = sseHub.subscribe(user.id, (event) => sseEvents.push(event as SseEvent));

  try {
    const projRes = await postAction(app, tok.plainToken, 'project.create', {
      name: '巡检项目',
      type: '通用项目',
    });
    const proj = (projRes.body.data as { project: { id: string } }).project;
    for (const [title, priority, dueDate] of [
      ['巡检高优任务一', '高', '2026-10-10'],
      ['巡检任务二', '中', '2026-10-11'],
      ['巡检任务三', '低', '2026-10-12'],
    ] as const) {
      const r = await postAction(app, tok.plainToken, 'task.create', {
        projectId: proj.id,
        title,
        priority,
        dueDate,
      });
      assert.equal(r.status, 200);
    }
    const isoProjRes = await postAction(app, tok.plainToken, 'project.create', {
      name: '巡检隔离项目',
      aiScopePolicy: 'isolated',
    });
    const isoProj = (isoProjRes.body.data as { project: { id: string } }).project;
    const isoTRes = await postAction(app, tok.plainToken, 'task.create', {
      projectId: isoProj.id,
      title: '巡检隔离机密任务',
      priority: '高',
      dueDate: '2026-10-10',
    });
    const isoTask = (isoTRes.body.data as { task: { id: string } }).task;

    // 1) Statutory holiday (2026-10-01 09:05) -> skipped non_workday, 0 suggestions
    const holidayResults = tickPatrolEngine({
      db,
      actionEngine,
      sseHub,
      now: new Date(2026, 9, 1, 9, 5, 0),
    });
    assert.equal(holidayResults.length, 1);
    assert.equal(holidayResults[0]?.kind, 'morning');
    assert.equal(holidayResults[0]?.executed, false);
    assert.equal(holidayResults[0]?.skippedReason, 'non_workday');
    assert.equal(countPendingInbox(db, user.id), 0);

    // 2) Normal weekend (2026-10-18 09:05 Sunday) -> skipped non_workday
    const weekendResults = tickPatrolEngine({
      db,
      actionEngine,
      sseHub,
      now: new Date(2026, 9, 18, 9, 5, 0),
    });
    assert.equal(weekendResults.length, 1);
    assert.equal(weekendResults[0]?.executed, false);
    assert.equal(weekendResults[0]?.skippedReason, 'non_workday');
    assert.equal(countPendingInbox(db, user.id), 0);

    // 3) Makeup workday (2026-10-10 09:05 Saturday 补班) -> morning patrol executes
    const makeupResults = tickPatrolEngine({
      db,
      actionEngine,
      sseHub,
      now: new Date(2026, 9, 10, 9, 5, 0),
    });
    const morning = makeupResults.find((r) => r.kind === 'morning') as
      | PatrolRunResult
      | undefined;
    assert.ok(morning);
    assert.equal(morning.executed, true);
    assert.equal(morning.date, '2026-10-10');
    assert.ok((morning.suggestionCount ?? 0) > 0);

    const pendingAfterMorning = countPendingInbox(db, user.id);
    assert.equal(morning.suggestionCount, pendingAfterMorning);
    const pendingRows = db
      .prepare(
        `SELECT action_name, payload_json, source_json
         FROM inbox_suggestions
         WHERE user_id = ? AND status = 'pending'`
      )
      .all(user.id) as Array<{ action_name: string; payload_json: string; source_json: string }>;
    const actionNames = new Set(pendingRows.map((r) => r.action_name));
    assert.ok(actionNames.has('task.set_top3'));
    assert.ok(actionNames.has('task.schedule_block'));
    for (const row of pendingRows) {
      const source = JSON.parse(row.source_json) as { via?: string; date?: string };
      assert.equal(source.via, 'patrol_morning');
      assert.equal(source.date, '2026-10-10');
      const payload = JSON.parse(row.payload_json) as { id?: string };
      assert.notEqual(payload.id, isoTask.id);
    }

    const runsRow = db
      .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'patrol_runs'")
      .get(user.id) as { value_json: string } | undefined;
    assert.ok(runsRow);
    const runs = JSON.parse(runsRow.value_json) as Record<string, { morningAt?: string; eodAt?: string }>;
    assert.ok(runs['2026-10-10']?.morningAt);

    assert.ok(
      sseEvents.some((e) => e.type === 'patrol.morning_ready' && e.date === '2026-10-10')
    );

    // 4) Second tick same day (09:10) -> skipped already_ran_today, zero duplicates
    const secondResults = tickPatrolEngine({
      db,
      actionEngine,
      sseHub,
      now: new Date(2026, 9, 10, 9, 10, 0),
    });
    assert.equal(secondResults.length, 1);
    assert.equal(secondResults[0]?.executed, false);
    assert.equal(secondResults[0]?.skippedReason, 'already_ran_today');
    assert.equal(countPendingInbox(db, user.id), pendingAfterMorning);

    // 5) EOD tick (17:50) -> saves review:eod:2026-10-10 draft + broadcasts SSE
    const eodResults = tickPatrolEngine({
      db,
      actionEngine,
      sseHub,
      now: new Date(2026, 9, 10, 17, 50, 0),
    });
    const eod = eodResults.find((r) => r.kind === 'eod') as PatrolRunResult | undefined;
    assert.ok(eod);
    assert.equal(eod.executed, true);
    assert.equal(eod.date, '2026-10-10');
    assert.equal(eod.draftDocId, 'review:eod:2026-10-10');
    assert.ok((eod.sseDelivered ?? 0) >= 1);

    const eodEvents = sseEvents.filter(
      (e) => e.type === 'patrol.eod_ready'
    ) as Array<{ type: string; date: string; draftDocId?: string }>;
    assert.equal(eodEvents.length, 1);
    assert.equal(eodEvents[0]?.date, '2026-10-10');
    assert.equal(eodEvents[0]?.draftDocId, 'review:eod:2026-10-10');

    const draftRow = db
      .prepare(
        `SELECT version, markdown FROM document_versions
         WHERE owner_id = ? AND project_id = 'review:eod:2026-10-10' AND task_id = ''
         ORDER BY version DESC LIMIT 1`
      )
      .get(user.id) as { version: number; markdown: string } | undefined;
    assert.ok(draftRow);
    assert.equal(draftRow.version, 1);
    assert.ok(draftRow.markdown.includes('# 2026-10-10 下班前结转总结草稿'));
    assert.ok(draftRow.markdown.includes('巡检高优任务一'));

    const runsAfterEod = JSON.parse(
      (
        db
          .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'patrol_runs'")
          .get(user.id) as { value_json: string }
      ).value_json
    ) as Record<string, { morningAt?: string; eodAt?: string }>;
    assert.ok(runsAfterEod['2026-10-10']?.eodAt);

    // 6) GET /api/workspace/patrol-status
    const statusRes = await app.request(
      'http://127.0.0.1/api/workspace/patrol-status?date=2026-10-10',
      { headers: bearer(tok.plainToken) }
    );
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      today: string;
      isWorkday: boolean;
      prefs: { morningEnabled: boolean; morningTime: string; eodEnabled: boolean; eodTime: string };
      todayRun: { morningAt?: string; eodAt?: string } | null;
      latestEodDraft: { projectId: string; version: number; markdown: string } | null;
    };
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.today, '2026-10-10');
    assert.equal(statusBody.isWorkday, true);
    assert.deepEqual(statusBody.prefs, {
      morningEnabled: true,
      morningTime: '09:00',
      eodEnabled: true,
      eodTime: '17:45',
    });
    assert.ok(statusBody.todayRun?.morningAt);
    assert.ok(statusBody.todayRun?.eodAt);
    assert.equal(statusBody.latestEodDraft?.projectId, 'review:eod:2026-10-10');
    assert.ok(statusBody.latestEodDraft?.markdown.includes('下班前结转总结草稿'));

    const holidayStatusRes = await app.request(
      'http://127.0.0.1/api/workspace/patrol-status?date=2026-10-01',
      { headers: bearer(tok.plainToken) }
    );
    assert.equal(((await holidayStatusRes.json()) as { isWorkday: boolean }).isWorkday, false);
    const weekendStatusRes = await app.request(
      'http://127.0.0.1/api/workspace/patrol-status?date=2026-10-18',
      { headers: bearer(tok.plainToken) }
    );
    assert.equal(((await weekendStatusRes.json()) as { isWorkday: boolean }).isWorkday, false);

    // 7) user.settings.update normalizes patrol_prefs
    const setPrefs = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'patrol_prefs',
      value: { morningEnabled: false, morningTime: '8:05', eodEnabled: true, eodTime: '18:30' },
    });
    assert.equal(setPrefs.status, 200);
    const prefsValue = (setPrefs.body.data as { value: Record<string, unknown> }).value;
    assert.deepEqual(prefsValue, {
      morningEnabled: false,
      morningTime: '08:05',
      eodEnabled: true,
      eodTime: '18:30',
    });
    const statusAfterPrefs = await app.request(
      'http://127.0.0.1/api/workspace/patrol-status?date=2026-10-10',
      { headers: bearer(tok.plainToken) }
    );
    const statusAfterPrefsBody = (await statusAfterPrefs.json()) as {
      prefs: { morningEnabled: boolean; morningTime: string; eodEnabled: boolean; eodTime: string };
    };
    assert.deepEqual(statusAfterPrefsBody.prefs, {
      morningEnabled: false,
      morningTime: '08:05',
      eodEnabled: true,
      eodTime: '18:30',
    });

    const invalidPrefs = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'patrol_prefs',
      value: { morningTime: '25:99', eodTime: 'nope' },
    });
    assert.equal(invalidPrefs.status, 200);
    assert.deepEqual((invalidPrefs.body.data as { value: Record<string, unknown> }).value, {
      morningEnabled: true,
      morningTime: '09:00',
      eodEnabled: true,
      eodTime: '17:45',
    });

    // 8) POST /api/workspace/patrol/run
    const badRun = await app.request('http://127.0.0.1/api/workspace/patrol/run', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ kind: 'noon' }),
    });
    assert.equal(badRun.status, 400);
    assert.equal(((await badRun.json()) as { code: string }).code, 'validation_error');

    const eodRun = await app.request('http://127.0.0.1/api/workspace/patrol/run', {
      method: 'POST',
      headers: authHeaders(tok.plainToken),
      body: JSON.stringify({ kind: 'eod', force: true }),
    });
    assert.equal(eodRun.status, 200);
    const eodRunBody = (await eodRun.json()) as {
      ok: boolean;
      result: PatrolRunResult;
    };
    assert.equal(eodRunBody.ok, true);
    assert.equal(eodRunBody.result.kind, 'eod');
    assert.equal(eodRunBody.result.executed, true);
    const today = formatLocalYmd(new Date());
    assert.equal(eodRunBody.result.date, today);
    assert.equal(eodRunBody.result.draftDocId, `review:eod:${today}`);
  } finally {
    unsubscribe();
    db.close();
  }
});

test('Wave2 WP2.5: offline and timeout chat requests return errors with ZERO ghost rows in chat_messages', async () => {
  // Offline: default relay bridge has no worker poller
  {
    const db = openDatabase(':memory:', { initSchema: true });
    const user = createUser(db, {
      username: 'wave2-offline-user',
      password: 'wave2-pass-offline',
      role: 'member',
    });
    const tok = createUserApiToken(db, {
      userId: user.id,
      name: 'offline-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const { app, relayBridge } = createApiApp({ db });
    try {
      assert.equal(countChatMessages(db, user.id), 0);
      const res = await postChat(app, tok.plainToken, {
        scopeId: 'global',
        message: '离线时发送的消息不应写入历史',
      });
      assert.equal(res.status, 503);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'channel_offline');
      assert.equal(
        res.body.error,
        '个人 Agent 通道当前离线，未写入历史记录，恢复后可重试。'
      );
      assert.equal(countChatMessages(db, user.id), 0);

      const histRes = await app.request('http://127.0.0.1/api/ai/chat?scopeId=global', {
        headers: bearer(tok.plainToken),
      });
      const histBody = (await histRes.json()) as { messages: unknown[] };
      assert.equal(histBody.messages.length, 0);
    } finally {
      relayBridge.close();
      db.close();
    }
  }

  // Timeout: relay accepts round 1 tool query, then times out on round 2
  {
    const db = openDatabase(':memory:', { initSchema: true });
    const user = createUser(db, {
      username: 'wave2-timeout-user',
      password: 'wave2-pass-timeout',
      role: 'member',
    });
    const tok = createUserApiToken(db, {
      userId: user.id,
      name: 'timeout-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const { bridge, calls } = createMockRelayBridge({
      online: true,
      ask: async (_opts, i) => {
        if (i === 0) {
          return queryBlock({ tool: 'query_tasks', args: { limit: 5 } });
        }
        throw new Error('AI relay channel timed out');
      },
    });
    const { app } = createApiApp({ db, relayBridge: bridge });
    try {
      const res = await postChat(app, tok.plainToken, {
        scopeId: 'global',
        message: '超时重试不应留下幽灵气泡',
      });
      assert.equal(res.status, 502);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'ai_failed');
      assert.equal(res.body.error, 'AI relay channel timed out');
      assert.equal(calls.length, 2);
      assert.equal(countChatMessages(db, user.id), 0);

      const histRes = await app.request('http://127.0.0.1/api/ai/chat?scopeId=global', {
        headers: bearer(tok.plainToken),
      });
      const histBody = (await histRes.json()) as { messages: unknown[] };
      assert.equal(histBody.messages.length, 0);
    } finally {
      db.close();
    }
  }
});
