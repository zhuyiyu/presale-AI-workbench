import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { Actor, User } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import {
  buildGlobalAiContext,
  buildNaturalChineseSystemPrompt,
} from '../src/ai/context-builder.js';
import {
  DEFAULT_ONLINE_WINDOW_MS,
  RelayBridge,
  TASK_EXPIRY_GRACE_MS,
  type RelayDispatchPayload,
} from '../src/ai/relay-bridge.js';
import type { AuthEnv } from '../src/auth/middleware.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function agentHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function makeActor(user: User): Actor {
  return {
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    moduleFlags: user.moduleFlags,
    aiPolicy: user.aiPolicy,
    authType: 'session',
    allowDirectWrite: true,
  };
}

function superAdminActor(): Actor {
  return {
    userId: 'usr_phase1_super',
    username: 'phase1-super',
    displayName: 'Phase 1',
    role: 'super_admin',
    status: 'active',
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
    aiPolicy: {
      chat: true,
      directWrite: true,
      hostMemory: true,
      hostDocs: true,
      dailyLimit: 100,
      allowedModels: [],
    },
    authType: 'session',
    allowDirectWrite: true,
  };
}

function upsertSetting(db: DatabaseSync, userId: string, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, setting_key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`
  ).run(userId, key, JSON.stringify(value), new Date().toISOString());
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

async function claimTask(bridge: RelayBridge, timeoutMs = 2_000): Promise<RelayDispatchPayload> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const task = await bridge.take(0);
    if (task) return task;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for relay task');
}

function startLoopbackServer(app: Hono<AuthEnv>): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info: AddressInfo) => {
      resolve({
        baseUrl: `http://127.0.0.1:${info.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

test('Phase1 Fix1/Fix2: mock worker catalog filtering, fail-fast error once, sanitization, timeout and session over real HTTP', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'phase1-worker',
    password: 'phase1-pass-fedcba',
    role: 'member',
  });
  const token = createUserApiToken(db, {
    userId: user.id,
    name: 'phase1-worker-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const agentToken = 'phase1-agent-token-9f3a';
  const bridge = new RelayBridge({ defaultTimeoutMs: 120 });
  const { app } = createApiApp({ db, relayBridge: bridge, relayAgentToken: agentToken });
  const server = await startLoopbackServer(app);
  const workerAuth = { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' };
  try {
    // Mock worker publishes a synthetic chat catalog through the relay protocol.
    // Boundary: empty model ids are dropped and catalogs are capped at 400 entries.
    const workerCatalog = [
      { id: 'acme/chat-preferred', label: 'Acme Chat Preferred', group: 'mock-worker' },
      { id: 'acme/chat-other', label: 'Acme Chat Other', group: 'mock-worker' },
      { id: 'acme/chat-zeta', label: 'Acme Chat Zeta', group: 'mock-worker' },
      ...Array.from({ length: 397 }, (_, idx) => ({ id: `acme/extra-${idx}` })),
    ];
    const invalidCatalogRes = await fetch(`${server.baseUrl}/api/relay/catalog`, {
      method: 'POST',
      headers: workerAuth,
      body: JSON.stringify({ models: [{ id: '', label: 'invalid-empty-id' }] }),
    });
    assert.equal(invalidCatalogRes.status, 400);
    const catalogRes = await fetch(`${server.baseUrl}/api/relay/catalog`, {
      method: 'POST',
      headers: workerAuth,
      body: JSON.stringify({
        defaultModel: 'acme/chat-preferred',
        models: workerCatalog,
        agent: { name: 'mock-worker', driver: 'mock', version: 'test' },
      }),
    });
    assert.equal(catalogRes.status, 200);
    const modelsRes = await fetch(`${server.baseUrl}/api/ai/models`, {
      headers: authHeaders(token.plainToken),
    });
    assert.equal(modelsRes.status, 200);
    const modelsBody = (await modelsRes.json()) as {
      catalog: { defaultModel: string; models: Array<{ id: string }> };
      connectedAgent: { agentDisplayName: string; name?: string; driver?: string } | null;
    };
    assert.equal(modelsBody.catalog.models.length, 400);
    assert.equal(modelsBody.catalog.models.some((m) => m.id === ''), false);
    assert.deepEqual(
      modelsBody.catalog.models.slice(0, 3).map((m) => m.id),
      ['acme/chat-preferred', 'acme/chat-other', 'acme/chat-zeta']
    );
    assert.equal(modelsBody.catalog.defaultModel, 'acme/chat-preferred');
    assert.equal(modelsBody.connectedAgent?.agentDisplayName, '个人 Agent');

    // Start a chat request and let the mock worker claim it over HTTP.
    const chatPromise = fetch(`${server.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: '请验证错误脱敏与快速失败' }),
    });
    let task: RelayDispatchPayload | null = null;
    for (let i = 0; i < 100 && !task; i += 1) {
      const takeRes = await fetch(`${server.baseUrl}/api/relay/take?waitMs=0`, {
        method: 'POST',
        headers: workerAuth,
      });
      if (takeRes.status === 200) {
        task = (await takeRes.json()) as RelayDispatchPayload;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert.ok(task, 'expected the mock worker to claim a relay task');

    // Wrong session must be rejected and must not complete the task.
    const wrongSession = await fetch(`${server.baseUrl}/api/relay/heartbeat`, {
      method: 'POST',
      headers: workerAuth,
      body: JSON.stringify({ id: task.id, session: 'b'.repeat(64), stage: 'thinking' }),
    });
    assert.equal(wrongSession.status, 409);
    const wrongReply = await fetch(`${server.baseUrl}/api/relay/reply`, {
      method: 'POST',
      headers: workerAuth,
      body: JSON.stringify({ id: task.id, session: 'b'.repeat(64), text: '不应成功' }),
    });
    assert.equal(wrongReply.status, 409);

    // Valid heartbeat with a host path and secret must be sanitized in progress detail.
    const heartbeat = await fetch(`${server.baseUrl}/api/relay/heartbeat`, {
      method: 'POST',
      headers: workerAuth,
      body: JSON.stringify({
        id: task.id,
        session: task.session,
        stage: 'calling',
        detail: 'reading /opt/example/private/key.txt Bearer abc.def-123',
      }),
    });
    assert.equal(heartbeat.status, 200);
    assert.deepEqual(await heartbeat.json(), { ok: true, cancel: false });

    // Reply error exactly once: first succeeds, duplicate is rejected, chat gets sanitized 502.
    const rawError =
      'Upstream 403: Bearer abc.def-123 wba_abcdef123456 at https://gateway.example.com/v1 /opt/example/secret/config.json';
    const replyRes = await fetch(`${server.baseUrl}/api/relay/reply`, {
      method: 'POST',
      headers: workerAuth,
      body: JSON.stringify({ id: task.id, session: task.session, error: rawError }),
    });
    assert.equal(replyRes.status, 200);
    assert.deepEqual(await replyRes.json(), { ok: true });
    const duplicateReply = await fetch(`${server.baseUrl}/api/relay/reply`, {
      method: 'POST',
      headers: workerAuth,
      body: JSON.stringify({ id: task.id, session: task.session, error: 'duplicate' }),
    });
    assert.ok(duplicateReply.status === 404 || duplicateReply.status === 409);

    const chatRes = await chatPromise;
    assert.equal(chatRes.status, 502);
    const chatBody = (await chatRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(chatBody.ok, false);
    assert.equal(chatBody.code, 'ai_failed');
    assert.ok(chatBody.error.includes('Upstream 403'));
    assert.equal(chatBody.error.includes('abc.def-123'), false);
    assert.equal(chatBody.error.includes('wba_abcdef123456'), false);
    assert.equal(chatBody.error.includes('https://'), false);
    assert.equal(chatBody.error.includes('/opt/'), false);
    assert.equal(chatBody.error.includes('secret/config.json'), false);

    // Timeout path: task is claimed but never answered, request times out with zero ghost rows.
    const timeoutChat = fetch(`${server.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: '请验证超时' }),
    });
    let timeoutTask: RelayDispatchPayload | null = null;
    for (let i = 0; i < 100 && !timeoutTask; i += 1) {
      const takeRes = await fetch(`${server.baseUrl}/api/relay/take?waitMs=0`, {
        method: 'POST',
        headers: workerAuth,
      });
      if (takeRes.status === 200) timeoutTask = (await takeRes.json()) as RelayDispatchPayload;
      else await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(timeoutTask, 'expected a second task for timeout check');
    const timeoutRes = await timeoutChat;
    assert.equal(timeoutRes.status, 502);
    const timeoutBody = (await timeoutRes.json()) as { ok: boolean; error: string };
    assert.equal(timeoutBody.ok, false);
    assert.match(timeoutBody.error, /timed out|超时/i);

    const ghostRow = db
      .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?')
      .get(user.id) as { c: number };
    assert.equal(ghostRow.c, 0, 'failed/timed-out chats must leave zero ghost rows');

    // Missing/wrong relay credentials are rejected.
    const missingAuth = await fetch(`${server.baseUrl}/api/relay/status`);
    assert.equal(missingAuth.status, 401);
    const wrongAuth = await fetch(`${server.baseUrl}/api/relay/status`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongAuth.status, 401);
  } finally {
    bridge.close();
    await server.close();
    db.close();
  }
});

test('Phase1 Fix2: /api/relay/reply error fail-fast rejects /api/ai/chat with 502 and zero ghost rows', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'phase1-failfast',
    password: 'phase1-pass-fedcba',
    role: 'member',
  });
  const token = createUserApiToken(db, {
    userId: user.id,
    name: 'phase1-failfast-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const agentToken = 'phase1-agent-token-9f3a';
  const bridge = new RelayBridge({ defaultTimeoutMs: 30_000 });
  const { app } = createApiApp({ db, relayBridge: bridge, relayAgentToken: agentToken });
  try {
    // Neither text nor error is rejected by schema validation.
    const invalidReply = await app.request('http://127.0.0.1/api/relay/reply', {
      method: 'POST',
      headers: agentHeaders(agentToken),
      body: JSON.stringify({ id: 'task-without-payload', session: 'a'.repeat(64) }),
    });
    assert.equal(invalidReply.status, 400);
    const invalidBody = (await invalidReply.json()) as { ok: boolean; code: string };
    assert.equal(invalidBody.ok, false);
    assert.equal(invalidBody.code, 'validation_error');

    // Establish worker heartbeat so /api/ai/chat dispatches instead of 503.
    const heartbeat = await app.request('http://127.0.0.1/api/relay/take?waitMs=0', {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}` },
    });
    assert.equal(heartbeat.status, 204);

    const chatPromise = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: '请验证快速失败上报' }),
    });

    let task: RelayDispatchPayload | null = null;
    for (let i = 0; i < 100 && !task; i += 1) {
      const takeRes = await app.request('http://127.0.0.1/api/relay/take?waitMs=0', {
        method: 'POST',
        headers: { authorization: `Bearer ${agentToken}` },
      });
      if (takeRes.status === 200) {
        task = (await takeRes.json()) as RelayDispatchPayload;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert.ok(task, 'expected a relay task for the chat request');

    const startedAt = Date.now();
    const replyRes = await app.request('http://127.0.0.1/api/relay/reply', {
      method: 'POST',
      headers: agentHeaders(agentToken),
      body: JSON.stringify({
        id: task.id,
        session: task.session,
        error: 'Upstream 403: quota exceeded',
      }),
    });
    assert.equal(replyRes.status, 200);
    assert.deepEqual(await replyRes.json(), { ok: true });

    const chatRes = await chatPromise;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 500, `fail-fast reply should settle well under 30s timeout, took ${elapsedMs}ms`);
    assert.equal(chatRes.status, 502);
    const chatBody = (await chatRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(chatBody.ok, false);
    assert.equal(chatBody.code, 'ai_failed');
    assert.ok(
      chatBody.error.includes('Upstream 403: quota exceeded'),
      `expected upstream error in body, got: ${chatBody.error}`
    );

    const countRow = db
      .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?')
      .get(user.id) as { c: number };
    assert.equal(countRow.c, 0, 'failed chat must leave zero ghost rows');
  } finally {
    bridge.close();
    db.close();
  }
});

test('Phase1 Fix3: 45s timeout keeps isOnline() true during 10s grace window and default window is 75s', async () => {
  assert.ok(DEFAULT_ONLINE_WINDOW_MS >= 75_000);
  assert.equal(TASK_EXPIRY_GRACE_MS, 10_000);
  const actor = superAdminActor();

  // 1) 45s timeout with 40s online window: expiry timer must arm 10s grace window.
  {
    let fakeNow = 1_000_000;
    const bridge = new RelayBridge({
      onlineWindowMs: 40_000,
      defaultTimeoutMs: 45_000,
      now: () => fakeNow,
    });
    try {
      const askPromise = bridge.ask({
        actor,
        scopeId: 'phase1-grace',
        messages: [{ role: 'user', content: '45s timeout grace check' }],
        timeoutMs: 25,
      });
      askPromise.catch(() => undefined);
      const task = await bridge.take(0);
      assert.ok(task);
      assert.equal(bridge.isOnline(), true);

      // Advance fake clock by 45s: past both 40s heartbeat window and task deadline.
      fakeNow += 45_000;
      // Wait for the real short expiry timer to fire; it should arm +10s grace.
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(bridge.isOnline(), true, 'grace window must keep channel online after expiry');

      fakeNow += 53;
      assert.equal(bridge.isOnline(), true);
      fakeNow += 5_000;
      assert.equal(bridge.isOnline(), true);
      fakeNow += 11_000;
      assert.equal(bridge.isOnline(), false, 'channel should turn offline after grace window elapses');
    } finally {
      bridge.close();
    }
  }

  // 2) Default 75s window: after take(), +45s stays online; updateCatalog()/reply() refresh heartbeat.
  {
    let fakeNow = 2_000_000;
    const bridge = new RelayBridge({ now: () => fakeNow });
    try {
      assert.equal(bridge.isOnline(), false);
      await bridge.take(0);
      assert.equal(bridge.isOnline(), true);
      fakeNow += 45_000;
      assert.equal(bridge.isOnline(), true, '45s < 75s default online window');
      fakeNow += 31_000;
      assert.equal(bridge.isOnline(), false, '76s since take should be offline');

      bridge.updateCatalog({
        defaultModel: 'mock/phase1-model',
        models: [{ id: 'mock/phase1-model', label: 'Phase 1 Model' }],
      });
      assert.equal(bridge.isOnline(), true, 'updateCatalog refreshes agent heartbeat');
      fakeNow += 45_000;
      assert.equal(bridge.isOnline(), true);
      fakeNow += 31_000;
      assert.equal(bridge.isOnline(), false);

      const askPromise = bridge.ask({
        actor,
        scopeId: 'phase1-reply-refresh',
        messages: [{ role: 'user', content: 'reply refresh check' }],
        timeoutMs: 200_000,
      });
      const task = await bridge.take(0);
      assert.ok(task);
      fakeNow += 80_000;
      assert.equal(bridge.isOnline(), true, 'in-flight delivered task keeps channel online');
      bridge.reply({ id: task.id, session: task.session, text: '完成' });
      assert.equal(await askPromise, '完成');
      assert.equal(bridge.isOnline(), true, 'reply refreshes agent heartbeat');
      fakeNow += 76_000;
      assert.equal(bridge.isOnline(), false);
    } finally {
      bridge.close();
    }
  }
});

test('Phase1 Fix4: POST /api/ai/chat reads saved Settings chatModel and chatReasoning with explicit override', async () => {
  const savedChatModelEnv = process.env.WB_CHAT_MODEL;
  const savedChatReasoningEnv = process.env.WB_CHAT_REASONING;
  delete process.env.WB_CHAT_MODEL;
  delete process.env.WB_CHAT_REASONING;
  const db = openDatabase(':memory:', { initSchema: true });
  const bridge = new RelayBridge({ defaultTimeoutMs: 10_000 });
  try {
    const user = createUser(db, {
      username: 'phase1-settings',
      password: 'phase1-pass-a1b2c3',
      role: 'member',
    });
    const token = createUserApiToken(db, {
      userId: user.id,
      name: 'phase1-settings-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    bridge.updateCatalog({
      defaultModel: 'acme/chat-pro',
      models: [
        { id: 'acme/chat-fast', label: 'Acme Chat Fast' },
        { id: 'acme/chat-pro', label: 'Acme Chat Pro' },
        { id: 'mock/explicit-model', label: 'Explicit Model' },
      ],
    });
    const { app } = createApiApp({ db, relayBridge: bridge });

    // Saved Settings model + reasoning are used when request omits them.
    upsertSetting(db, user.id, 'ai_settings', {
      chatModel: 'acme/chat-fast',
      chatReasoning: 'medium',
    });
    const p1 = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: '使用已保存设置' }),
    });
    const t1 = await claimTask(bridge);
    assert.equal(t1.wb_model, 'acme/chat-fast');
    assert.equal(t1.wb_reasoning, 'medium');
    bridge.reply({ id: t1.id, session: t1.session, text: '设置生效' });
    const r1 = await p1;
    assert.equal(r1.status, 200);

    // Unset reasoning falls back to 'low'.
    upsertSetting(db, user.id, 'ai_settings', {
      chatModel: 'acme/chat-fast',
    });
    const p2 = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: '默认推理档位' }),
    });
    const t2 = await claimTask(bridge);
    assert.equal(t2.wb_model, 'acme/chat-fast');
    assert.equal(t2.wb_reasoning, 'low');
    bridge.reply({ id: t2.id, session: t2.session, text: '默认 low' });
    const r2 = await p2;
    assert.equal(r2.status, 200);

    // Explicit request model + reasoning override saved Settings.
    const p3 = app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({
        scopeId: 'global',
        message: '显式覆盖设置',
        model: 'mock/explicit-model',
        reasoning: 'high',
      }),
    });
    const t3 = await claimTask(bridge);
    assert.equal(t3.wb_model, 'mock/explicit-model');
    assert.equal(t3.wb_reasoning, 'high');
    bridge.reply({ id: t3.id, session: t3.session, text: '显式覆盖成功' });
    const r3 = await p3;
    assert.equal(r3.status, 200);
  } finally {
    bridge.close();
    db.close();
    if (savedChatModelEnv === undefined) delete process.env.WB_CHAT_MODEL;
    else process.env.WB_CHAT_MODEL = savedChatModelEnv;
    if (savedChatReasoningEnv === undefined) delete process.env.WB_CHAT_REASONING;
    else process.env.WB_CHAT_REASONING = savedChatReasoningEnv;
  }
});

test('Phase1 Fix7: natural Chinese system prompt forbids internal IDs in user-facing prose', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const user = createUser(db, {
      username: 'phase1-prompt',
      password: 'phase1-pass-99xx88',
      role: 'member',
    });
    const prompt = buildNaturalChineseSystemPrompt(
      buildGlobalAiContext(db, makeActor(user), '2026-12-25')
    );
    assert.ok(prompt.includes('【回复表达规范】'));
    assert.ok(prompt.includes('严禁露出'));
    for (const token of ['`prj_`', '`tsk_`', '`evt_`', '`not_`', '`ibx_`', '`p1`', '`t1`']) {
      assert.ok(prompt.includes(token), `system prompt should mention ${token}`);
    }
    assert.ok(prompt.includes('`wb-query`'));
    assert.ok(prompt.includes('`wb-suggestions`'));

    // Prompt wording is not a substitute for authorization results: isolated projects must not leak.
    const isolated = db
      .prepare(
        `INSERT INTO projects (id, owner_id, name, client, type, stage, status, priority, risk, visibility, ai_scope_policy, modules_json, progress_summary, next_step, due_date, extra_json, version, created_at, updated_at)
         VALUES ('prj_phase1_iso', ?, '机密隔离项目', '', '交付', '进行中', 'active', '高', '低', 'private', 'isolated', '[]', '', '', '', '{}', 1, ?, ?)`
      )
      .run(user.id, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z');
    assert.equal(Number(isolated.changes), 1);
    db.prepare(
      `INSERT INTO tasks (id, owner_id, project_id, title, module, status, priority, due_date, follow_up_date, waiting_for, scheduled_date, scheduled_start, scheduled_end, pinned_top3_date, note, external_ref_json, version, completed_at, created_at, updated_at)
       VALUES ('tsk_phase1_iso', ?, 'prj_phase1_iso', '机密隔离任务', '', 'todo', '高', '', '', '', '', '', '', '', '', '{}', 1, '', ?, ?)`
    ).run(user.id, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z');
    const actor = makeActor(user);
    const isoCtx = buildGlobalAiContext(db, actor, '2026-12-25');
    const isoPrompt = buildNaturalChineseSystemPrompt(isoCtx);
    assert.equal(JSON.stringify(isoCtx).includes('机密隔离项目'), false);
    assert.equal(JSON.stringify(isoCtx).includes('机密隔离任务'), false);
    assert.equal(isoPrompt.includes('机密隔离项目'), false);
    assert.equal(isoPrompt.includes('机密隔离任务'), false);
  } finally {
    db.close();
  }
});
