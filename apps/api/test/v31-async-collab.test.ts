import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { Actor } from '@workbench/shared';
import { createApiApp, createRelayInternalApp } from '../src/app.js';
import { RelayBridge, type RelayDispatchPayload } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { mapNewsRow } from '../src/routes/workspace-shared.js';
import type { SseEvent } from '../src/sse/hub.js';

const RELAY_AGENT_TOKEN = 'relay-v31-async-token';

function bearer(token: string): Record<string, string> {
  return { 'content-type': 'application/json', authorization: `Bearer ${token}` };
}

function superAdminActor(overrides: Partial<Actor['aiPolicy']> = {}): Actor {
  return {
    userId: 'usr_v31_async_super',
    username: 'v31-super',
    displayName: 'V3.1 Super',
    role: 'super_admin',
    status: 'active',
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
    aiPolicy: {
      chat: true,
      directWrite: true,
      hostMemory: false,
      hostDocs: false,
      dailyLimit: 100,
      allowedModels: [],
      ...overrides,
    },
    authType: 'session',
    allowDirectWrite: true,
  };
}

function makeUser(db: DatabaseSync, username: string, role: 'super_admin' | 'member', aiPolicy?: Record<string, unknown>) {
  const user = createUser(db, { username, password: '{{SECRET_9axq2w7m}}', role });
  if (aiPolicy) {
    db.prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?').run(JSON.stringify(aiPolicy), user.id);
  }
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: `${username}-full`,
    scopes: ['full'],
    allowDirectWrite: true,
  });
  return { user, token: tok.plainToken };
}

async function takeTask(
  bridge: RelayBridge,
  timeoutMs = 2_000,
  instanceId?: string
): Promise<RelayDispatchPayload> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const task = await bridge.take(0, undefined, instanceId);
    if (task) return task;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for relay task');
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 2_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('timed out waiting for condition');
}

test('V3.1 RelayBridge: live heartbeat extends lease, 40s-style watchdog fail-fast, cancel returns cancel=true', async () => {
  const actor = superAdminActor({ hostMemory: true, hostDocs: false });
  const bridge = new RelayBridge({ ownerUserId: actor.userId });
  bridge.updateCatalog({
    protocolVersion: '1.1',
    instanceId: 'inst_v31_hb_000001',
    headerInstanceId: 'inst_v31_hb_000001',
    capabilities: { memory: true, hostDocs: false, structuredOutput: false },
    agent: { name: 'Synthetic Worker', driver: 'fixture', version: '1.1.0' },
  });
  try {
    const progress: Array<{ stage: string; detail?: string; round?: number }> = [];
    let createdId = '';
    let createdSession = '';
    const askPromise = bridge.ask({
      actor,
      scopeId: 'global',
      requestedCapability: 'work_assist',
      messages: [{ role: 'user', content: '慢思考测试' }],
      heartbeatTimeoutMs: 60,
      safetyCapMs: 2_000,
      queryHint: '测试 Bearer sk-secret123 项目',
      projectHint: 'global',
      onTaskCreated: (id, session) => {
        createdId = id;
        createdSession = session;
      },
      onProgress: (p) => progress.push(p),
    });
    const task = await takeTask(bridge, 2_000, 'inst_v31_hb_000001');
    assert.equal(task.id, createdId);
    assert.equal(task.session, createdSession);
    assert.equal(task.wbCapability, 'work_assist');
    assert.equal(task.wb_capability, 'work_assist');
    assert.equal(task.wbHostMemory, true);
    assert.equal(task.wb_host_memory, true);
    assert.equal(task.wbHostDocs, false);
    assert.equal(task.wb_host_docs, false);
    assert.equal(task.skipMemory, false);
    assert.equal(task.tools, 1);
    assert.equal(task.wb_query_hint, '测试 Bearer [已脱敏] 项目');
    assert.equal(task.wbQueryHint, '测试 Bearer [已脱敏] 项目');

    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      const hb = bridge.heartbeat({
        id: task.id,
        session: task.session,
        instanceId: 'inst_v31_hb_000001',
        stage: 'memory_search',
        detail: `正在检索记忆 ${i}`,
        round: 1,
      });
      assert.deepEqual(hb, { ok: true, cancel: false });
    }
    assert.ok(progress.length >= 4);
    assert.equal(progress.at(-1)?.stage, 'memory_search');
    bridge.reply({ id: task.id, session: task.session, instanceId: 'inst_v31_hb_000001', text: '完成' });
    assert.equal(await askPromise, '完成');

    // No heartbeat at all -> fail-fast with heartbeat_timeout.
    const staleBridge = new RelayBridge();
    try {
      const stalePromise = staleBridge.ask({
        actor,
        scopeId: 'stale',
        requestedCapability: 'work_assist',
        messages: [{ role: 'user', content: '断联测试' }],
        heartbeatTimeoutMs: 45,
        safetyCapMs: 2_000,
      });
      const staleTask = await takeTask(staleBridge);
      const started = Date.now();
      await assert.rejects(stalePromise, (err: unknown) => {
        const e = err as { code?: string; message?: string };
        assert.equal(e.code, 'heartbeat_timeout');
        assert.ok(String(e.message).includes('无心跳'));
        return true;
      });
      assert.ok(Date.now() - started < 800, 'heartbeat timeout should settle quickly');
      assert.throws(
        () => staleBridge.heartbeat({ id: staleTask.id, session: staleTask.session }),
        (err: unknown) => (err as { status?: number }).status === 404
      );
    } finally {
      staleBridge.close();
    }

    // Explicit cancellation aborts waiting promise and tells heartbeat cancel=true.
    const cancelBridge = new RelayBridge();
    try {
      const cancelPromise = cancelBridge.ask({
        actor,
        scopeId: 'cancel',
        requestedCapability: 'work_assist',
        messages: [{ role: 'user', content: '取消测试' }],
        heartbeatTimeoutMs: 1_000,
        safetyCapMs: 5_000,
      });
      const cancelTask = await takeTask(cancelBridge);
      assert.equal(cancelBridge.cancelTask(cancelTask.id), true);
      await assert.rejects(cancelPromise, (err: unknown) => (err as { code?: string }).code === 'cancelled');
      assert.deepEqual(
        cancelBridge.heartbeat({ id: cancelTask.id, session: cancelTask.session }),
        { ok: true, cancel: true }
      );
      assert.throws(
        () => cancelBridge.reply({ id: cancelTask.id, session: cancelTask.session, text: 'late' }),
        (err: unknown) => (err as { status?: number }).status === 409
      );
    } finally {
      cancelBridge.close();
    }

    // /heartbeat route returns 200 {ok:true,cancel} and 404 after unknown task.
    const routeBridge = new RelayBridge();
    const relayApp = createRelayInternalApp({ relayBridge: routeBridge, agentToken: 'agent-token-v31' });
    try {
      const unknown = await relayApp.request('http://127.0.0.1/heartbeat', {
        method: 'POST',
        headers: bearer('agent-token-v31'),
        body: JSON.stringify({ id: 'missing', session: 'a'.repeat(64) }),
      });
      assert.equal(unknown.status, 404);
      const askP = routeBridge.ask({
        actor,
        scopeId: 'route-hb',
        requestedCapability: 'work_assist',
        messages: [{ role: 'user', content: '路由心跳' }],
        heartbeatTimeoutMs: 1_000,
      });
      const t = await takeTask(routeBridge);
      const hbRes = await relayApp.request('http://127.0.0.1/heartbeat', {
        method: 'POST',
        headers: bearer('agent-token-v31'),
        body: JSON.stringify({ id: t.id, session: t.session, stage: 'thinking', detail: '思考中', elapsedMs: 123 }),
      });
      assert.equal(hbRes.status, 200);
      assert.deepEqual(await hbRes.json(), { ok: true, cancel: false });
      routeBridge.reply({ id: t.id, session: t.session, text: 'ok' });
      assert.equal(await askP, 'ok');
    } finally {
      routeBridge.close();
    }
  } finally {
    bridge.close();
  }
});

test('V3.1 Async jobs: POST /api/ai/jobs progress SSE, duplicate guard, cancel no ghost rows, upstream error fail-fast redacted', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const bridge = new RelayBridge({ defaultHeartbeatTimeoutMs: 80 });
  const { app, sseHub } = createApiApp({ db, relayBridge: bridge, relayAgentToken: RELAY_AGENT_TOKEN });
  const user = makeUser(db, 'v31-async-user', 'super_admin');
  const events: SseEvent[] = [];
  const unsub = sseHub.subscribe(user.user.id, (ev) => events.push(ev as SseEvent));
  try {
    // Establish worker poller so the channel is online.
    await bridge.take(0);
    // 1) Happy path with heartbeat + reply
    const createRes = await app.request('http://127.0.0.1/api/ai/jobs', {
      method: 'POST',
      headers: bearer(user.token),
      body: JSON.stringify({ scopeId: 'global', message: '请帮我看看今天的安排' }),
    });
    assert.equal(createRes.status, 202);
    const created = (await createRes.json()) as {
      ok: boolean;
      jobId: string;
      status: string;
      scopeId: string;
      stage: string;
      detail: string;
      startedAt: string;
    };
    assert.equal(created.ok, true);
    assert.equal(created.status, 'queued');
    assert.equal(created.scopeId, 'global');
    assert.ok(created.jobId.startsWith('job_'));

    // Duplicate active job in same scope is rejected.
    const dupRes = await app.request('http://127.0.0.1/api/ai/jobs', {
      method: 'POST',
      headers: bearer(user.token),
      body: JSON.stringify({ scopeId: 'global', message: '重复提交' }),
    });
    assert.equal(dupRes.status, 409);
    const dupBody = (await dupRes.json()) as { code: string; job: { jobId: string } };
    assert.equal(dupBody.code, 'job_already_running');
    assert.equal(dupBody.job.jobId, created.jobId);

    const activeRes = await app.request('http://127.0.0.1/api/ai/jobs/active?scopeId=global', {
      headers: { authorization: `Bearer ${user.token}` },
    });
    const activeBody = (await activeRes.json()) as { ok: boolean; job: { jobId: string; status: string } | null };
    assert.equal(activeBody.ok, true);
    assert.equal(activeBody.job?.jobId, created.jobId);

    const task = await takeTask(bridge);
    const hbRes = await app.request('http://127.0.0.1/api/relay/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${RELAY_AGENT_TOKEN}` },
      body: JSON.stringify({
        id: task.id,
        session: task.session,
        stage: 'memory_search',
        detail: '正在检索已授权的长期记忆…',
        round: 1,
      }),
    });
    assert.equal(hbRes.status, 200);
    assert.deepEqual(await hbRes.json(), { ok: true, cancel: false });
    await new Promise((r) => setTimeout(r, 30));
    const midRes = await app.request(`http://127.0.0.1/api/ai/jobs/${created.jobId}`, {
      headers: { authorization: `Bearer ${user.token}` },
    });
    const midBody = (await midRes.json()) as {
      job: { status: string; stage: string; detail: string; userPreview?: string };
    };
    assert.equal(midBody.job.status, 'running');
    assert.equal(midBody.job.stage, 'memory_search');
    assert.equal(midBody.job.detail, '正在检索已授权的长期记忆…');
    assert.equal(midBody.job.userPreview, '请帮我看看今天的安排');

    await new Promise((r) => setTimeout(r, 25));
    bridge.heartbeat({ id: task.id, session: task.session, stage: 'generating', detail: '正在整理回复…' });
    bridge.reply({ id: task.id, session: task.session, text: '今天共有 2 项重点。' });
    const doneJob = await waitFor(async () => {
      const r = await app.request(`http://127.0.0.1/api/ai/jobs/${created.jobId}`, {
        headers: { authorization: `Bearer ${user.token}` },
      });
      const b = (await r.json()) as { job: { status: string; result: Record<string, unknown> | null } };
      return b.job.status === 'completed' ? b.job : null;
    });
    assert.equal(doneJob.result?.reply, '今天共有 2 项重点。');
    const msgCount = db
      .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ? AND scope_id = ?')
      .get(user.user.id, 'global') as { c: number };
    assert.equal(msgCount.c, 2);
    const activeAfter = await app.request('http://127.0.0.1/api/ai/jobs/active?scopeId=global', {
      headers: { authorization: `Bearer ${user.token}` },
    });
    assert.equal(((await activeAfter.json()) as { job: unknown }).job, null);
    assert.ok(events.some((e) => e.type === 'ai.job_progress' && e.jobId === created.jobId));
    assert.ok(events.some((e) => e.type === 'ai.job_done' && e.jobId === created.jobId));

    // 2) Cancel while running -> cancelled, heartbeat cancel=true, late reply rejected, zero ghost rows
    const create2 = await app.request('http://127.0.0.1/api/ai/jobs', {
      method: 'POST',
      headers: bearer(user.token),
      body: JSON.stringify({ scopeId: 'cancel-scope', message: '请慢慢思考' }),
    });
    assert.equal(create2.status, 202);
    const job2 = (await create2.json()) as { jobId: string };
    const task2 = await takeTask(bridge);
    const cancelRes = await app.request(`http://127.0.0.1/api/ai/jobs/${job2.jobId}/cancel`, {
      method: 'POST',
      headers: bearer(user.token),
      body: JSON.stringify({}),
    });
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(await cancelRes.json(), { ok: true, jobId: job2.jobId, status: 'cancelled' });
    assert.deepEqual(bridge.heartbeat({ id: task2.id, session: task2.session }), {
      ok: true,
      cancel: true,
    });
    assert.throws(
      () => bridge.reply({ id: task2.id, session: task2.session, text: '迟到回复' }),
      (err: unknown) => (err as { status?: number }).status === 409
    );
    await new Promise((r) => setTimeout(r, 30));
    const job2Row = db.prepare('SELECT status, error_code FROM ai_jobs WHERE id = ?').get(job2.jobId) as {
      status: string;
      error_code: string;
    };
    assert.equal(job2Row.status, 'cancelled');
    const ghost2 = db
      .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ? AND scope_id = ?')
      .get(user.user.id, 'cancel-scope') as { c: number };
    assert.equal(ghost2.c, 0);
    assert.ok(events.some((e) => e.type === 'ai.job_cancelled' && e.jobId === job2.jobId));

    // 3) Upstream error fail-fast with redaction and zero ghost rows
    const create3 = await app.request('http://127.0.0.1/api/ai/jobs', {
      method: 'POST',
      headers: bearer(user.token),
      body: JSON.stringify({ scopeId: 'error-scope', message: '触发上游报错' }),
    });
    assert.equal(create3.status, 202);
    const job3 = (await create3.json()) as { jobId: string };
    const task3 = await takeTask(bridge);
    const startedErr = Date.now();
    const replyErr = await app.request('http://127.0.0.1/api/relay/reply', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${RELAY_AGENT_TOKEN}` },
      body: JSON.stringify({
        id: task3.id,
        session: task3.session,
        error: 'Upstream 403: Bearer sk-secret123 quota exceeded',
      }),
    });
    assert.equal(replyErr.status, 200);
    const failedJob = await waitFor(async () => {
      const r = await app.request(`http://127.0.0.1/api/ai/jobs/${job3.jobId}`, {
        headers: { authorization: `Bearer ${user.token}` },
      });
      const b = (await r.json()) as {
        job: { status: string; errorCode: string; errorMessage: string };
      };
      return b.job.status === 'failed' ? b.job : null;
    });
    assert.ok(Date.now() - startedErr < 1_000);
    assert.equal(failedJob.errorCode, 'upstream_error');
    assert.ok(!failedJob.errorMessage.includes('sk-secret123'));
    assert.ok(!failedJob.errorMessage.includes('Bearer sk-'));
    const ghost3 = db
      .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ? AND scope_id = ?')
      .get(user.user.id, 'error-scope') as { c: number };
    assert.equal(ghost3.c, 0);
    assert.ok(events.some((e) => e.type === 'ai.job_failed' && e.jobId === job3.jobId));

    // 4) Heartbeat timeout (short test override) -> failed heartbeat_timeout, zero ghost rows
    const create4 = await app.request('http://127.0.0.1/api/ai/jobs', {
      method: 'POST',
      headers: bearer(user.token),
      body: JSON.stringify({ scopeId: 'silent-scope', message: '通道失联测试' }),
    });
    assert.equal(create4.status, 202);
    const job4 = (await create4.json()) as { jobId: string };
    await takeTask(bridge);
    const failedHb = await waitFor(async () => {
      const r = await app.request(`http://127.0.0.1/api/ai/jobs/${job4.jobId}`, {
        headers: { authorization: `Bearer ${user.token}` },
      });
      const b = (await r.json()) as {
        job: { status: string; errorCode: string; errorMessage: string };
      };
      return b.job.status === 'failed' ? b.job : null;
    }, 2_000);
    assert.equal(failedHb.errorCode, 'heartbeat_timeout');
    assert.ok(failedHb.errorMessage.includes('无心跳'));
    const ghost4 = db
      .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ? AND scope_id = ?')
      .get(user.user.id, 'silent-scope') as { c: number };
    assert.equal(ghost4.c, 0);
  } finally {
    unsub();
    bridge.close();
    db.close();
  }
});

test('V3.1 Controlled collaboration flags: hostMemory/hostDocs resolved server-side and double-written', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const bridge = new RelayBridge({ defaultTimeoutMs: 5_000 });
  const { app } = createApiApp({ db, relayBridge: bridge });
  try {
    const memOnly = makeUser(db, 'v31-mem-only', 'super_admin', {
      chat: true,
      directWrite: true,
      hostMemory: true,
      hostDocs: false,
      dailyLimit: 100,
      allowedModels: [],
    });
    const docsOnly = makeUser(db, 'v31-docs-only', 'super_admin', {
      chat: true,
      directWrite: true,
      hostMemory: false,
      hostDocs: true,
      dailyLimit: 100,
      allowedModels: [],
    });
    const bothOff = makeUser(db, 'v31-off', 'super_admin', {
      chat: true,
      directWrite: true,
      hostMemory: false,
      hostDocs: false,
      dailyLimit: 100,
      allowedModels: [],
    });
    const memberTry = makeUser(db, 'v31-member', 'member', {
      chat: true,
      directWrite: true,
      hostMemory: true,
      hostDocs: true,
      dailyLimit: 100,
      allowedModels: [],
    });

    const cases: Array<{
      label: string;
      userId: string;
      token: string;
      cap: 'work_assist' | 'restricted';
      mem: boolean;
      docs: boolean;
      skipMemory: boolean;
      tools: 0 | 1;
      protocol: '1.0' | '1.1';
    }> = [
      { label: 'memory-only', userId: memOnly.user.id, token: memOnly.token, cap: 'work_assist', mem: true, docs: false, skipMemory: false, tools: 1, protocol: '1.1' },
      { label: 'docs-only', userId: docsOnly.user.id, token: docsOnly.token, cap: 'work_assist', mem: false, docs: true, skipMemory: false, tools: 1, protocol: '1.1' },
      { label: 'both-off', userId: bothOff.user.id, token: bothOff.token, cap: 'restricted', mem: false, docs: false, skipMemory: true, tools: 0, protocol: '1.1' },
      { label: 'member-denied', userId: memberTry.user.id, token: memberTry.token, cap: 'restricted', mem: false, docs: false, skipMemory: true, tools: 0, protocol: '1.1' },
      { label: 'legacy-1-0', userId: memOnly.user.id, token: memOnly.token, cap: 'restricted', mem: false, docs: false, skipMemory: true, tools: 0, protocol: '1.0' },
    ];

    for (const cse of cases) {
      const caseBridge = new RelayBridge({
        defaultTimeoutMs: 5_000,
        ownerUserId: cse.userId,
      });
      const instId = `inst_collab_${cse.label}_001`.slice(0, 40).padEnd(16, '0');
      if (cse.protocol === '1.1') {
        caseBridge.updateCatalog({
          protocolVersion: '1.1',
          instanceId: instId,
          headerInstanceId: instId,
          capabilities: { memory: true, hostDocs: true, structuredOutput: false },
          agent: { name: 'Synthetic Worker', driver: 'fixture', version: '1.1.0' },
        });
      } else {
        caseBridge.updateCatalog({
          protocolVersion: '1.0',
          agent: { name: 'Legacy Worker', driver: 'fixture', version: '1.0.0' },
        });
      }
      const { app: caseApp } = createApiApp({ db, relayBridge: caseBridge });
      try {
        // Client-sent capabilityMode=work_assist must be ignored in favor of server RBAC + owner + protocol.
        const p = caseApp.request('http://127.0.0.1/api/ai/chat', {
          method: 'POST',
          headers: bearer(cse.token),
          body: JSON.stringify({
            scopeId: `scope-${cse.label}`,
            message: '查一下之前的记忆和项目文档',
            capabilityMode: 'work_assist',
          }),
        });
        const task = await takeTask(caseBridge, 2_000, cse.protocol === '1.1' ? instId : undefined);
        assert.equal(task.wbCapability, cse.cap, `${cse.label} wbCapability`);
        assert.equal(task.wb_capability, cse.cap, `${cse.label} wb_capability`);
        assert.equal(task.wbHostMemory, cse.mem, `${cse.label} wbHostMemory`);
        assert.equal(task.wb_host_memory, cse.mem, `${cse.label} wb_host_memory`);
        assert.equal(task.wbHostDocs, cse.docs, `${cse.label} wbHostDocs`);
        assert.equal(task.wb_host_docs, cse.docs, `${cse.label} wb_host_docs`);
        assert.equal(task.skipMemory, cse.skipMemory, `${cse.label} skipMemory`);
        assert.equal(task.tools, cse.tools, `${cse.label} tools`);
        if (cse.mem || cse.docs) {
          assert.equal(task.wb_query_hint, '查一下之前的记忆和项目文档');
          assert.equal(task.wb_project_hint, `scope-${cse.label}`);
        } else {
          assert.equal(task.wb_query_hint, undefined);
        }
        caseBridge.reply({
          id: task.id,
          session: task.session,
          ...(cse.protocol === '1.1' ? { instanceId: instId } : {}),
          text: 'ok',
        });
        const res = await p;
        assert.equal(res.status, 200);
      } finally {
        await caseBridge.close();
      }
    }
  } finally {
    bridge.close();
    db.close();
  }
});

test('V3.1 TOP3/smart-schedule anti-false-alarm: existing_pending vs no_candidates branches', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const { app } = createApiApp({ db });
  const user = makeUser(db, 'v31-top3-user', 'member');
  const auth = bearer(user.token);
  const postAction = async (name: string, payload: Record<string, unknown>) => {
    const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ payload }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    // No candidates at all
    const emptySched = await app.request('http://127.0.0.1/api/ai/smart-schedule', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ from: '2026-12-28', days: 1 }),
    });
    const emptySchedBody = (await emptySched.json()) as {
      statusReason: string;
      createdCount: number;
      existingPendingCount: number;
      summaryZh: string;
    };
    assert.equal(emptySchedBody.createdCount, 0);
    assert.equal(emptySchedBody.statusReason, 'no_candidates');
    assert.equal(emptySchedBody.existingPendingCount, 0);
    assert.equal(emptySchedBody.summaryZh, '当前暂无待排期任务');

    const emptyTop3 = await app.request('http://127.0.0.1/api/ai/top3-fill', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ date: '2026-12-28' }),
    });
    const emptyTop3Body = (await emptyTop3.json()) as {
      statusReason: string;
      createdCount: number;
      summaryZh: string;
    };
    assert.equal(emptyTop3Body.createdCount, 0);
    assert.equal(emptyTop3Body.statusReason, 'no_candidates');
    assert.equal(emptyTop3Body.summaryZh, '暂无可补位的待办任务');

    // Create a task then generate; second click reports existing_pending truthfully.
    const t = await postAction('task.create', { title: '待补位任务', priority: '高', dueDate: '2026-12-28' });
    assert.equal(t.status, 200);
    const first = await app.request('http://127.0.0.1/api/ai/top3-fill', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ date: '2026-12-28' }),
    });
    const firstBody = (await first.json()) as {
      createdCount: number;
      roundId: string;
      statusReason: string;
      existingPendingCount: number;
      existingRoundId: string | null;
    };
    assert.equal(firstBody.createdCount, 1);
    assert.equal(firstBody.statusReason, 'created');
    assert.equal(firstBody.existingPendingCount, 0);
    assert.equal(firstBody.existingRoundId, null);

    const second = await app.request('http://127.0.0.1/api/ai/top3-fill', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ date: '2026-12-28' }),
    });
    const secondBody = (await second.json()) as {
      createdCount: number;
      statusReason: string;
      existingPendingCount: number;
      existingRoundId: string | null;
      summaryZh: string;
    };
    assert.equal(secondBody.createdCount, 0);
    assert.equal(secondBody.statusReason, 'existing_pending');
    assert.equal(secondBody.existingPendingCount, 1);
    assert.equal(secondBody.existingRoundId, firstBody.roundId);
    assert.equal(secondBody.summaryZh, '已有 1 条补位建议待你确认');
    assert.ok(!secondBody.summaryZh.includes('已满'));
  } finally {
    db.close();
  }
});

test('mapNewsRow exposes bilingual fields (titleZh, originalTitle, translation) from data_json or ai_cache_json', () => {
  const fromData = mapNewsRow({
    id: 'n1',
    data_json: JSON.stringify({
      title: 'English Title',
      titleZh: '中文标题',
      originalTitle: 'Original English',
      translation: '中文译文正文',
      body: 'English body',
    }),
    ai_cache_json: '{}',
    first_seen_at: '2026-12-26T00:00:00.000Z',
    last_seen_at: '2026-12-26T00:00:00.000Z',
  });
  assert.equal(fromData.titleZh, '中文标题');
  assert.equal(fromData.originalTitle, 'Original English');
  assert.equal(fromData.translation, '中文译文正文');

  const fromAiCache = mapNewsRow({
    id: 'n2',
    data_json: JSON.stringify({ title: 'Fallback Title', body: 'Body' }),
    ai_cache_json: JSON.stringify({ title_zh: '缓存中文标题', translation_zh: '缓存中文译文' }),
    first_seen_at: '2026-12-26T00:00:00.000Z',
    last_seen_at: '2026-12-26T00:00:00.000Z',
  });
  assert.equal(fromAiCache.titleZh, '缓存中文标题');
  assert.equal(fromAiCache.originalTitle, '');
  assert.equal(fromAiCache.translation, '缓存中文译文');
});

