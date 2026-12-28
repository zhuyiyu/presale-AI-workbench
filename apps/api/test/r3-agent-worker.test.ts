import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import type { Actor, User } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { RelayBridge, type RelayBridgeOptions } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { runDailyLearningTick } from '../src/jobs/scheduler.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const WORKER_PATH = join(ROOT, 'channels/agent-worker/worker.mjs');
const RELAY_TOKEN = 'test-relay-token';
const MODEL_KEY = 'test-model-key';

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await sleep(20);
  }
  throw new Error(`waitFor timeout${last ? `: ${String(last)}` : ''}`);
}

function toActor(user: User): Actor {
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

interface ModelRecord {
  auth: string;
  body: Record<string, unknown>;
  aborted: boolean;
}

async function startModelServer() {
  const requests: ModelRecord[] = [];
  let delayMs = 0;
  let mode: 'ok' | 'error' | 'empty' = 'ok';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      void (async () => {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = {};
        }
        const record: ModelRecord = {
          auth: String(req.headers.authorization ?? ''),
          body,
          aborted: false,
        };
        requests.push(record);
        res.on('close', () => {
          if (!res.writableEnded) record.aborted = true;
        });
        if (delayMs > 0) await sleep(delayMs);
        if (record.aborted || res.destroyed) return;
        if (mode === 'error') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'upstream failure sk-leak-secret https://leak.invalid/x /tmp/private/key' }));
          return;
        }
        const msgs = Array.isArray(body.messages)
          ? (body.messages as Array<{ role?: string; content?: unknown }>)
          : [];
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
        const userText =
          typeof lastUser?.content === 'string'
            ? lastUser.content
            : JSON.stringify(lastUser?.content ?? '');
        let content = `模型回复：${userText.slice(0, 30)}`;
        try {
          const parsed = JSON.parse(userText) as Record<string, unknown>;
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof parsed.day === 'string' &&
            typeof parsed.explore === 'string'
          ) {
            content = JSON.stringify({
              title: `每日一知-${parsed.explore}-${String(parsed.index)}`,
              summary: `摘要-${parsed.day}-${String(parsed.index)}`,
              body: `正文-${String(parsed.explore)}`,
              source: '本地夹具',
            });
          }
        } catch {
          // normal chat content
        }
        if (mode === 'empty') content = '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
      })();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    setDelay(ms: number) {
      delayMs = ms;
    },
    setMode(next: 'ok' | 'error' | 'empty') {
      mode = next;
    },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

async function startHarness(options: { bridge?: Partial<RelayBridgeOptions> } = {}) {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'r3-owner',
    password: 'r2-test-password',
    role: 'super_admin',
    aiPolicy: { chat: true, hostMemory: true },
  });
  const token = createUserApiToken(db, { userId: owner.id, name: 'r3-owner', scopes: ['full'] });
  const bridge = new RelayBridge({ ownerUserId: owner.id, ...(options.bridge ?? {}) });
  const api = createApiApp({ db, relayBridge: bridge, relayAgentToken: RELAY_TOKEN });
  const server = await new Promise<ReturnType<typeof serve>>((resolveServer) => {
    const s = serve({ fetch: api.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolveServer(s));
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const model = await startModelServer();
  const actor = toActor(owner);
  return {
    db,
    owner,
    token,
    bridge,
    api,
    model,
    actor,
    baseUrl,
    relayBaseUrl: `${baseUrl}/api/relay`,
    authHeaders: {
      authorization: `Bearer ${token.plainToken}`,
      'content-type': 'application/json',
    },
    async status() {
      const res = await fetch(`${baseUrl}/api/relay/status`, {
        headers: { authorization: `Bearer ${RELAY_TOKEN}` },
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    async close() {
      await bridge.close();
      await new Promise<void>((done) => server.close(() => done()));
      await model.close();
      db.close();
    },
  };
}

function startWorker(env: Record<string, string>) {
  const child = spawn(process.execPath, [WORKER_PATH], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir(), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    output += chunk.toString();
  });
  return {
    child,
    getOutput: () => output,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await Promise.race([
        new Promise<void>((done) => child.once('exit', () => done())),
        sleep(2000).then(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
        }),
      ]);
      if (child.exitCode === null) {
        await new Promise<void>((done) => child.once('exit', () => done()));
      }
    },
  };
}

function workerEnv(
  harness: Awaited<ReturnType<typeof startHarness>>,
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    WB_RELAY_BASE_URL: harness.relayBaseUrl,
    WB_AGENT_KEY: RELAY_TOKEN,
    WB_MODEL_BASE_URL: harness.model.baseUrl,
    WB_MODEL_KEY: MODEL_KEY,
    WB_MODEL: 'mock-model',
    WB_LEARNING_MODEL: 'mock-learning-model',
    WB_AGENT_HEARTBEAT_INTERVAL_MS: '100',
    WB_AGENT_CATALOG_INTERVAL_MS: '200',
    WB_AGENT_POLL_WAIT_MS: '500',
    ...extra,
  };
}

test('R3 item 4: independent worker registers 1.1, chats, answers article, fails fast, cancels, and generates learning cards', async () => {
  const h = await startHarness();
  const worker = startWorker(workerEnv(h));
  try {
    const online = await waitFor(async () => {
      const s = await h.status();
      return s.body.online === true ? s.body : null;
    }, 5000);
    assert.ok(online);
    const agent = online.connectedAgent as Record<string, unknown>;
    assert.equal(agent.protocolVersion, '1.1');
    assert.match(String(agent.instanceId), /^[A-Za-z0-9._-]{16,64}$/);
    assert.deepEqual(agent.capabilities, { memory: false, hostDocs: false, structuredOutput: false });
    assert.equal(agent.version, '0.4.0');
    const catalog = online.catalog as { defaultModel: string; models: Array<{ id: string }> };
    assert.equal(catalog.defaultModel, 'mock-model');
    assert.deepEqual(catalog.models.map((m) => m.id).sort(), ['mock-learning-model', 'mock-model']);
    const statusText = JSON.stringify(online);
    assert.equal(statusText.includes(MODEL_KEY), false);
    assert.equal(statusText.includes(RELAY_TOKEN), false);

    // Chat via real HTTP API
    const chatRes = await fetch(`${h.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({ scopeId: 'global', message: '你好工作台' }),
    });
    assert.equal(chatRes.status, 200);
    const chatBody = (await chatRes.json()) as { ok: boolean; reply: string };
    assert.equal(chatBody.ok, true);
    assert.match(chatBody.reply, /模型回复/);
    assert.equal(h.model.requests.length, 1);
    const chatReq = h.model.requests[0]!;
    assert.equal(chatReq.auth, `Bearer ${MODEL_KEY}`);
    assert.equal(chatReq.body.model, 'mock-model');
    assert.equal(JSON.stringify(chatReq.body).includes(RELAY_TOKEN), false);

    // Daily learning 4 cards: actual scheduler parse + SQLite storage
    const learning = await runDailyLearningTick({
      db: h.db,
      relayBridge: h.bridge,
      now: new Date('2026-12-28T10:00:00+08:00'),
      env: {},
    });
    assert.equal(learning.executed, true);
    assert.equal(learning.generated, 4);
    assert.equal(learning.error, undefined);
    const learningReqs = h.model.requests.slice(1);
    assert.equal(learningReqs.length, 4);
    const explores = ['熟悉', '混合', '跨界', '混合'];
    const expectedTitles: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const req = learningReqs[i]!;
      assert.equal(req.body.model, 'mock-learning-model');
      const msgs = req.body.messages as Array<{ role: string; content: string }>;
      assert.equal(msgs.length, 2);
      assert.equal(msgs[0]!.role, 'system');
      assert.equal(msgs[1]!.role, 'user');
      const payload = JSON.parse(msgs[1]!.content) as Record<string, unknown>;
      assert.equal(payload.day, '2026-12-28');
      assert.equal(payload.explore, explores[i]);
      assert.equal(payload.index, i + 1);
      assert.equal(payload.total, 4);
      assert.deepEqual(payload.existingTitles, expectedTitles);
      expectedTitles.push(`每日一知-${explores[i]}-${i + 1}`);
    }
    const row = h.db
      .prepare('SELECT article_json FROM learning_days WHERE user_id = ? AND day = ?')
      .get(h.owner.id, '2026-12-28') as { article_json: string };
    const article = JSON.parse(row.article_json) as { items: Array<Record<string, unknown>> };
    assert.equal(article.items.length, 4);
    assert.deepEqual(article.items.map((card) => card.title), expectedTitles);
    assert.deepEqual(article.items.map((card) => card.explore), explores);
    assert.ok(
      article.items.every(
        (card) =>
          typeof card.summary === 'string' &&
          card.summary &&
          typeof card.body === 'string' &&
          card.body &&
          card.source === '本地夹具'
      )
    );

    // Article Q&A over real API
    const askRes = await fetch(`${h.baseUrl}/api/learning/ask`, {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({ day: '2026-12-28', question: '这篇文章讲了什么？' }),
    });
    assert.equal(askRes.status, 200);
    const askBody = (await askRes.json()) as { ok: boolean; reply: string };
    assert.equal(askBody.ok, true);
    assert.match(askBody.reply, /模型回复/);
    assert.equal(h.model.requests.length, 6);
    assert.equal(JSON.stringify(h.model.requests[5]!.body).includes('这篇文章讲了什么'), true);

    // Model error -> fast sanitized error reply
    h.model.setMode('error');
    const started = Date.now();
    const errRes = await fetch(`${h.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({ scopeId: 'global', message: '触发错误' }),
    });
    const elapsed = Date.now() - started;
    assert.equal(errRes.status, 502);
    const errBody = (await errRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(errBody.ok, false);
    assert.equal(errBody.code, 'ai_failed');
    assert.ok(elapsed < 2000, `error reply took ${elapsed}ms`);
    assert.match(errBody.error, /上游模型调用失败/);
    assert.equal(errBody.error.includes(MODEL_KEY), false);
    assert.equal(errBody.error.includes(RELAY_TOKEN), false);
    assert.equal(errBody.error.includes('sk-leak-secret'), false);
    assert.equal(errBody.error.includes('https://'), false);
    assert.equal(errBody.error.includes('/tmp/'), false);

    // Cancel -> worker aborts model request and sends no reply
    h.model.setMode('ok');
    h.model.setDelay(3000);
    let taskId = '';
    const askPromise = h.bridge.askTurn({
      actor: h.actor,
      scopeId: 'global',
      messages: [{ role: 'user', content: '取消测试' }],
      onTaskCreated: (id) => {
        taskId = id;
      },
    });
    const cancelledReq = await waitFor(
      () => (h.model.requests.length >= 8 ? h.model.requests[7]! : null),
      3000
    );
    assert.ok(cancelledReq);
    const beforeCancel = worker.getOutput().length;
    assert.equal(h.bridge.cancelTask(taskId), true);
    await assert.rejects(askPromise, (err: unknown) => (err as { code?: string }).code === 'cancelled');
    await waitFor(() => cancelledReq.aborted === true, 2000);
    await waitFor(() => worker.getOutput().slice(beforeCancel).includes('task cancelled'), 2000);
    assert.equal(worker.getOutput().slice(beforeCancel).includes('task replied'), false);
    h.model.setDelay(0);
    const afterCancel = await fetch(`${h.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({ scopeId: 'global', message: '取消后恢复' }),
    });
    assert.equal(afterCancel.status, 200);

    const output = worker.getOutput();
    assert.equal(output.includes(RELAY_TOKEN), false);
    assert.equal(output.includes(MODEL_KEY), false);
  } finally {
    await worker.stop();
    await h.close();
  }
});

test(
  'R3 item 4: worker heartbeats keep a default 40s watchdog chat alive beyond 40s and renew catalog',
  { timeout: 90000 },
  async () => {
    const h = await startHarness();
    const worker = startWorker({
      WB_RELAY_BASE_URL: h.relayBaseUrl,
      WB_AGENT_KEY: RELAY_TOKEN,
      WB_MODEL_BASE_URL: h.model.baseUrl,
      WB_MODEL_KEY: MODEL_KEY,
      WB_MODEL: 'mock-model',
      WB_AGENT_CATALOG_INTERVAL_MS: '200',
      WB_AGENT_POLL_WAIT_MS: '500',
      WB_AGENT_TASK_TIMEOUT_MS: '60000',
    });
    try {
      const online = await waitFor(async () => {
        const s = await h.status();
        return s.body.online === true ? s.body : null;
      }, 5000);
      assert.ok(online);
      const initialUpdatedAt = (online.catalog as { updatedAt?: string }).updatedAt ?? '';
      await sleep(450);
      const renewed = await h.status();
      const renewedUpdatedAt = (renewed.body.catalog as { updatedAt?: string }).updatedAt ?? '';
      assert.notEqual(renewedUpdatedAt, initialUpdatedAt);

      h.model.setDelay(41_200);
      const started = Date.now();
      const reply = await h.bridge.ask({
        actor: h.actor,
        scopeId: 'global',
        messages: [{ role: 'user', content: '超过四十秒的心跳任务' }],
      });
      const elapsed = Date.now() - started;
      assert.match(reply, /模型回复/);
      assert.ok(elapsed >= 40_500, `expected >40s task, got ${elapsed}ms`);
      assert.ok(elapsed < 60_000, `task exceeded budget: ${elapsed}ms`);
      assert.equal(h.model.requests.length, 1);
      const after = await h.status();
      assert.equal(after.body.online, true);
      const afterUpdatedAt = (after.body.catalog as { updatedAt?: string }).updatedAt ?? '';
      assert.notEqual(afterUpdatedAt, renewedUpdatedAt);
    } finally {
      await worker.stop();
      await h.close();
    }
  }
);

test('R3 item 4: worker retries lease conflict with backoff and enforces learning timeout below 60s', async () => {
  const h = await startHarness({ bridge: { onlineWindowMs: 300 } });
  const hold = await fetch(`${h.relayBaseUrl}/catalog`, {
    method: 'POST',
    headers: { authorization: `Bearer ${RELAY_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      defaultModel: 'legacy-model',
      models: [{ id: 'legacy-model' }],
      agent: { name: 'legacy', driver: 'fixture', version: '1.0' },
    }),
  });
  assert.equal(hold.status, 200);
  const worker = startWorker({
    WB_RELAY_BASE_URL: h.relayBaseUrl,
    WB_AGENT_KEY: RELAY_TOKEN,
    WB_MODEL_BASE_URL: h.model.baseUrl,
    WB_MODEL_KEY: MODEL_KEY,
    WB_MODEL: 'mock-model',
    WB_AGENT_HEARTBEAT_INTERVAL_MS: '100',
    WB_AGENT_CATALOG_INTERVAL_MS: '200',
    WB_AGENT_POLL_WAIT_MS: '500',
    WB_AGENT_BACKOFF_BASE_MS: '100',
    WB_AGENT_BACKOFF_MAX_MS: '400',
    WB_AGENT_LEARNING_TIMEOUT_MS: '200',
  });
  try {
    const online = await waitFor(async () => {
      const s = await h.status();
      const agent = s.body.connectedAgent as { protocolVersion?: string } | null;
      return s.body.online === true && agent?.protocolVersion === '1.1' ? s.body : null;
    }, 4000);
    assert.ok(online);
    h.model.setDelay(800);
    const started = Date.now();
    const res = await runDailyLearningTick({
      db: h.db,
      relayBridge: h.bridge,
      now: new Date('2026-12-28T10:00:00+08:00'),
      env: {},
    });
    const elapsed = Date.now() - started;
    assert.equal(res.executed, true);
    assert.equal(res.generated, 0);
    assert.ok(elapsed < 3000, `learning timeout took ${elapsed}ms`);
    assert.match(String(res.error ?? ''), /超时|timed out/i);
    const req = h.model.requests[0];
    assert.ok(req);
    await waitFor(() => req.aborted === true, 1500);
  } finally {
    await worker.stop();
    await h.close();
  }
});

test('R3 item 4: worker without configuration exits cleanly and defaults learning timeout below 60s', async () => {
  const mod = (await import(pathToFileURL(WORKER_PATH).href)) as {
    loadConfig: (env: Record<string, string>) => {
      learningTimeoutMs: number;
      heartbeatIntervalMs: number;
      instanceId: string;
    };
  };
  const cfg = mod.loadConfig({
    WB_RELAY_BASE_URL: 'http://127.0.0.1:1/api/relay',
    WB_AGENT_KEY: 'placeholder-token',
    WB_MODEL_BASE_URL: 'http://127.0.0.1:2/v1',
    WB_MODEL: 'm',
  });
  assert.equal(cfg.learningTimeoutMs, 55_000);
  assert.equal(cfg.heartbeatIntervalMs, 10_000);
  assert.match(cfg.instanceId, /^[A-Za-z0-9._-]{16,64}$/);
  const child = spawn(process.execPath, [WORKER_PATH], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir() },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stderr?.on('data', (chunk) => {
    out += chunk.toString();
  });
  child.stdout?.on('data', (chunk) => {
    out += chunk.toString();
  });
  const code = await new Promise<number | null>((done) => child.once('exit', (c) => done(c)));
  assert.equal(code, 2);
  assert.match(out, /WB_RELAY_BASE_URL/);
  assert.equal(out.includes('placeholder-token'), false);
});
