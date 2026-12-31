import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function stopChildProcess(child: ChildProcess, graceMs = 2000): Promise<void> {
  if (childExited(child)) return;
  const exitPromise = new Promise<void>((resolve) => {
    if (childExited(child)) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
  });
  child.kill('SIGTERM');
  const stopped = await Promise.race([
    exitPromise.then(() => true),
    sleep(graceMs).then(() => false),
  ]);
  if (stopped || childExited(child)) return;
  child.kill('SIGKILL');
  await Promise.race([exitPromise, sleep(graceMs)]);
  if (!childExited(child)) {
    throw new Error('child process did not exit after SIGKILL');
  }
}

function closeServer(server: {
  close(callback: () => void): unknown;
  closeAllConnections?: () => void;
}): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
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
  let hang = false;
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
        if (hang) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{"choices":[{"message":{"role":"assistant","content":');
          return;
        }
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
        let content = '';
        let isGeneration = false;
        try {
          const parsed = JSON.parse(userText) as Record<string, unknown>;
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof parsed.day === 'string' &&
            typeof parsed.explore === 'string'
          ) {
            isGeneration = true;
            content = JSON.stringify({
              title: `每日一知-${parsed.explore}-${String(parsed.index)}`,
              summary: `摘要-${parsed.day}-${String(parsed.index)}`,
              body: `正文-${String(parsed.explore)}`,
              source: '本地夹具',
              quiz: [1, 2, 3].map((n) => ({
                question: `问题 ${n}`,
                options: ['选项 A', '选项 B', '选项 C'],
                answerIndex: 1,
                explanation: `解析 ${n}`,
              })),
            });
          }
        } catch {
          // normal chat content
        }
        if (!isGeneration) {
          const systemMessage = msgs.find((m) => m.role === 'system');
          const systemText = typeof systemMessage?.content === 'string' ? systemMessage.content : '';
          if (systemText.includes('文章标题：')) {
            const title = systemText.match(/文章标题：([^\n]+)/)?.[1] ?? '';
            const summary = systemText.match(/文章摘要：([^\n]+)/)?.[1] ?? '';
            const articleBody = systemText.match(/文章正文：\n([^\n]+)/)?.[1] ?? '';
            content = `模型回复：${title}｜${summary}｜${articleBody}`;
          } else {
            content = `模型回复：${userText.slice(0, 30)}`;
          }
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
    setHang(next: boolean) {
      hang = next;
    },
    setMode(next: 'ok' | 'error' | 'empty') {
      mode = next;
    },
    close: () => closeServer(server),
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
      await closeServer(server);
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
      await stopChildProcess(child);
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

function readHealthFile(file: string): number | null {
  try {
    const value = Number(readFileSync(file, 'utf8').trim());
    return Number.isFinite(value) && value > 1 ? value : null;
  } catch {
    return null;
  }
}

function scriptedWorkerEnv(
  relayBaseUrl: string,
  healthFile: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    WB_RELAY_BASE_URL: relayBaseUrl,
    WB_AGENT_KEY: 'test-token',
    WB_MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
    WB_MODEL: 'm',
    WB_AGENT_RELAY_TIMEOUT_MS: '1000',
    WB_AGENT_POLL_WAIT_MS: '100',
    WB_AGENT_HEALTH_FILE: healthFile,
    ...extra,
  };
}

interface ScriptedCatalogRecord {
  arrivedAt: number;
  completedAt: number;
  status: number;
}

async function startScriptedRelay(options: {
  catalogStatuses: number[];
  firstCatalogDelayMs?: number;
  takeDelayMs?: number;
  takeReject409Once?: boolean;
  take409DelayMs?: number;
}) {
  const records: ScriptedCatalogRecord[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let catalogIndex = 0;
  let takeCount = 0;
  let finishDone!: () => void;
  const done = new Promise<void>((resolve) => {
    finishDone = resolve;
  });
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      void (async () => {
        const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (req.method !== 'POST' || path !== '/catalog') {
          if (path !== '/take') {
            res.writeHead(404);
            res.end();
            return;
          }
          takeCount += 1;
          if (options.takeReject409Once && takeCount === 1) {
            if (options.take409DelayMs) await sleep(options.take409DelayMs);
            if (!res.destroyed && !res.writableEnded) {
              res.writeHead(409, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, code: 'instance_mismatch' }));
            }
            return;
          }
          const timer = setTimeout(() => {
            timers.delete(timer);
            if (!res.destroyed && !res.writableEnded) {
              res.writeHead(204);
              res.end();
            }
          }, options.takeDelayMs ?? 50);
          timers.add(timer);
          return;
        }
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = {};
        }
        if (body.agent === null) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        const current = catalogIndex++;
        const status =
          options.catalogStatuses[Math.min(current, options.catalogStatuses.length - 1)] ?? 200;
        const record: ScriptedCatalogRecord = {
          arrivedAt: Date.now(),
          completedAt: 0,
          status,
        };
        records.push(record);
        if (current === 0 && options.firstCatalogDelayMs) {
          await sleep(options.firstCatalogDelayMs);
        }
        if (res.destroyed) return;
        if (status === 200) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}', () => {
            record.completedAt = Date.now();
            if (records.length === options.catalogStatuses.length) finishDone();
          });
        } else {
          res.writeHead(status, { 'content-type': 'text/plain' });
          res.end('fail', () => {
            record.completedAt = Date.now();
          });
        }
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    records,
    done,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await closeServer(server);
    },
  };
}

test('R3 item 4: independent worker registers 1.1, chats, answers article, fails fast, cancels, and generates learning cards', { timeout: 90_000 }, async () => {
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
    assert.equal(agent.version, '0.4.2');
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
      assert.equal(req.body.model, 'mock-model');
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
    const askReqBody = h.model.requests[5]!.body;
    assert.equal(JSON.stringify(askReqBody).includes('这篇文章讲了什么'), true);
    const askMessages = askReqBody.messages as Array<{ role: string; content: string }>;
    const askSystem = askMessages.find((m) => m.role === 'system')?.content ?? '';
    const firstCard = article.items[0]!;
    assert.ok(askSystem.includes(`文章标题：${String(firstCard.title)}`));
    assert.ok(askSystem.includes(`文章摘要：${String(firstCard.summary)}`));
    assert.ok(askSystem.includes(`文章正文：\n${String(firstCard.body)}`));
    assert.ok(askBody.reply.includes(String(firstCard.title)));
    assert.ok(askBody.reply.includes(String(firstCard.summary)));
    assert.ok(askBody.reply.includes(String(firstCard.body)));
    for (const other of article.items.slice(1)) {
      assert.equal(askSystem.includes(String(other.title)), false);
      assert.equal(askSystem.includes(String(other.summary)), false);
    }
    assert.equal(askBody.reply.includes('正文-混合'), false);
    assert.equal(askBody.reply.includes('正文-跨界'), false);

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

// Both slow default-window checks use isolated harnesses and can share wall-clock time; keeping the
// file well below --test-timeout=120000 ensures the per-file runner timeout never trips on real waits.
describe('R3 item 4: default watchdog and learning timeout windows (concurrent isolated harnesses)', { concurrency: 2 }, () => {
test(
  'R3 item 4: worker heartbeats keep a default 40s watchdog chat alive beyond 55s and renew catalog during long reasoning',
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

      h.model.setDelay(56_000);
      const started = Date.now();
      const askPromise = h.bridge.ask({
        actor: h.actor,
        scopeId: 'global',
        messages: [{ role: 'user', content: '超过五十秒的心跳任务' }],
      });
      await waitFor(() => (h.model.requests.length === 1 ? h.model.requests[0] : null), 3000);
      await sleep(450);
      assert.equal(h.model.requests.length, 1);
      const during = await h.status();
      const duringUpdatedAt = (during.body.catalog as { updatedAt?: string }).updatedAt ?? '';
      assert.notEqual(duringUpdatedAt, renewedUpdatedAt);
      const reply = await askPromise;
      const elapsed = Date.now() - started;
      assert.match(reply, /模型回复/);
      assert.ok(elapsed >= 55_500, `expected >55s task, got ${elapsed}ms`);
      assert.ok(elapsed < 60_000, `task exceeded budget: ${elapsed}ms`);
      assert.equal(h.model.requests.length, 1);
      const after = await h.status();
      assert.equal(after.body.online, true);
      const afterUpdatedAt = (after.body.catalog as { updatedAt?: string }).updatedAt ?? '';
      assert.notEqual(afterUpdatedAt, duringUpdatedAt);
    } finally {
      await worker.stop();
      await h.close();
    }
  }
);

test(
  'R3 item 4: learning generation timeout caps at 55s with a hanging model response body',
  { timeout: 80000 },
  async () => {
    const h = await startHarness();
    const worker = startWorker(workerEnv(h, { WB_AGENT_LEARNING_TIMEOUT_MS: '90000' }));
    try {
      const online = await waitFor(async () => {
        const s = await h.status();
        return s.body.online === true ? s.body : null;
      }, 5000);
      assert.ok(online);
      h.model.setHang(true);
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
      assert.match(String(res.error ?? ''), /超时|timed out/i);
      assert.ok(elapsed >= 54_000, `learning timeout fired too early: ${elapsed}ms`);
      assert.ok(elapsed < 59_000, `learning timeout must precede server 60s deadline: ${elapsed}ms`);
      assert.equal(h.model.requests.length, 1);
      await waitFor(() => (h.model.requests[0]!.aborted === true ? true : null), 1500);
      await sleep(300);
      assert.equal(h.model.requests.length, 1);
      const row = h.db
        .prepare('SELECT article_json FROM learning_days WHERE user_id = ? AND day = ?')
        .get(h.owner.id, '2026-12-28') as { article_json:string } | undefined;
      assert.equal(row, undefined);
      assert.equal(worker.getOutput().includes(MODEL_KEY), false);
      assert.equal(worker.getOutput().includes(RELAY_TOKEN), false);
    } finally {
      await worker.stop();
      await h.close();
    }
  }
);
});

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

test('R3 item 4: worker uses task-authorized models, rejects conflicts, and forwards non-catalog models', async () => {
  const h = await startHarness();
  const taken: Array<Record<string, unknown>> = [];
  const replies: Array<Record<string, unknown>> = [];
  const mutations: Array<(task: Record<string, unknown>) => Record<string, unknown>> = [];
  const originalTake = h.bridge.take.bind(h.bridge);
  (h.bridge as unknown as { take: typeof h.bridge.take }).take = (async (...args: Parameters<typeof h.bridge.take>) => {
    const task = await originalTake(...args);
    if (!task) return task;
    let delivered: Record<string, unknown> = { ...(task as unknown as Record<string, unknown>) };
    const mutate = mutations.shift();
    if (mutate) delivered = mutate(delivered);
    const meta = { ...delivered };
    delete meta.messages;
    taken.push(meta);
    return delivered as unknown as typeof task;
  }) as typeof h.bridge.take;
  const originalReply = h.bridge.reply.bind(h.bridge);
  (h.bridge as unknown as { reply: typeof h.bridge.reply }).reply = ((payload: Parameters<typeof h.bridge.reply>[0]) => {
    replies.push(payload as unknown as Record<string, unknown>);
    return originalReply(payload);
  }) as typeof h.bridge.reply;
  const worker = startWorker(workerEnv(h));
  try {
    const online = await waitFor(async () => {
      const s = await h.status();
      return s.body.online === true ? s.body : null;
    }, 5000);
    assert.ok(online);
    const member = createUser(h.db, {
      username: 'member-model',
      password: 'member-model-pass',
      role: 'member',
      aiPolicy: { chat: true, allowedModels: ['mock-model'] },
    });
    const memberToken = createUserApiToken(h.db, {
      userId: member.id,
      name: 'member-model',
      scopes: ['full'],
    }).plainToken;
    const memberHeaders = {
      authorization: `Bearer ${memberToken}`,
      'content-type': 'application/json',
    };
    const memberChat = (model: string, message: string) =>
      fetch(`${h.baseUrl}/api/ai/chat`, {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({ scopeId: 'global', message, model }),
      });
    const expectModel = (requestIndex: number, taskIndex: number, model: string) => {
      const task = taken[taskIndex]!;
      assert.equal(task.wb_model, model);
      assert.equal(task.wbModel, model);
      assert.equal(h.model.requests[requestIndex]!.body.model, model);
      return task;
    };

    const learning = await runDailyLearningTick({
      db: h.db,
      relayBridge: h.bridge,
      ownerActor: toActor(member),
      now: new Date('2026-12-28T10:00:00+08:00'),
      env: {},
    });
    assert.equal(learning.executed, true);
    assert.equal(learning.generated, 4);
    assert.equal(learning.error, undefined);
    assert.equal(h.model.requests.length, 4);
    assert.equal(taken.length, 4);
    assert.equal(replies.length, 4);
    for (let i = 0; i < 4; i += 1) expectModel(i, i, 'mock-model');

    const denied = await memberChat('mock-learning-model', '受限账号显式请求 B');
    assert.equal(denied.status, 403);
    assert.equal(((await denied.json()) as Record<string, unknown>).code, 'model_not_allowed');
    assert.equal(h.model.requests.length, 4);
    assert.equal(taken.length, 4);
    assert.equal(replies.length, 4);

    const policyRow = h.db
      .prepare('SELECT ai_policy_json FROM users WHERE id = ?')
      .get(member.id) as { ai_policy_json: string };
    const policy = JSON.parse(policyRow.ai_policy_json) as Record<string, unknown>;
    h.db
      .prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?')
      .run(
        JSON.stringify({
          ...policy,
          allowedModels: ['mock-model', 'mock-learning-model', 'custom/non-catalog-model'],
        }),
        member.id
      );

    const allowedB = await memberChat('mock-learning-model', '允许 B 后显式聊天');
    assert.equal(allowedB.status, 200);
    assert.equal(((await allowedB.json()) as Record<string, unknown>).ok, true);
    assert.equal(h.model.requests.length, 5);
    assert.equal(taken.length, 5);
    assert.equal(replies.length, 5);
    expectModel(4, 4, 'mock-learning-model');

    const custom = await memberChat('custom/non-catalog-model', '合法非目录模型转发');
    assert.equal(custom.status, 200);
    assert.equal(h.model.requests.length, 6);
    assert.equal(taken.length, 6);
    expectModel(5, 5, 'custom/non-catalog-model');

    for (const field of ['wb_model', 'wbModel'] as const) {
      mutations.push((task) => {
        if (field === 'wb_model') delete task.wbModel;
        else delete task.wb_model;
        return task;
      });
      const res = await memberChat('mock-model', `单字段别名 ${field}`);
      assert.equal(res.status, 200);
      const lastTask = taken.at(-1)!;
      if (field === 'wb_model') {
        assert.equal(lastTask.wb_model, 'mock-model');
        assert.equal('wbModel' in lastTask, false);
      } else {
        assert.equal(lastTask.wbModel, 'mock-model');
        assert.equal('wb_model' in lastTask, false);
      }
      assert.equal(h.model.requests.at(-1)!.body.model, 'mock-model');
    }

    const beforeConflictReqs = h.model.requests.length;
    const beforeConflictReplies = replies.length;
    mutations.push((task) => ({ ...task, wb_model: 'mock-model', wbModel: 'mock-learning-model' }));
    const conflict = await memberChat('mock-model', '双字段冲突');
    assert.equal(conflict.status, 502);
    const conflictBody = (await conflict.json()) as Record<string, unknown>;
    assert.equal(conflictBody.ok, false);
    const conflictError = String(conflictBody.error ?? '');
    assert.match(conflictError, /上游模型调用失败/);
    assert.equal(conflictError.includes('mock-model'), false);
    assert.equal(conflictError.includes('mock-learning-model'), false);
    assert.equal(conflictError.includes(MODEL_KEY), false);
    assert.equal(h.model.requests.length, beforeConflictReqs);
    assert.equal(replies.length, beforeConflictReplies + 1);
    assert.equal(taken.at(-1)!.wb_model, 'mock-model');
    assert.equal(taken.at(-1)!.wbModel, 'mock-learning-model');

    mutations.push((task) => ({ ...task, wb_model: '   ', wbModel: '' }));
    const invalid = await memberChat('mock-model', '无效显式模型');
    assert.equal(invalid.status, 502);
    assert.equal(h.model.requests.length, beforeConflictReqs);
    const invalidBody = (await invalid.json()) as Record<string, unknown>;
    assert.equal(String(invalidBody.error ?? '').includes('mock-model'), false);

    mutations.push((task) => {
      delete task.wb_model;
      delete task.wbModel;
      return task;
    });
    const legacy = await memberChat('mock-learning-model', '旧任务缺模型字段');
    assert.equal(legacy.status, 200);
    assert.equal(h.model.requests.length, beforeConflictReqs + 1);
    assert.equal(h.model.requests.at(-1)!.body.model, 'mock-model');
    assert.equal('wb_model' in taken.at(-1)!, false);
    assert.equal('wbModel' in taken.at(-1)!, false);
    assert.equal(replies.length, beforeConflictReplies + 3);
    assert.equal(worker.getOutput().includes(MODEL_KEY), false);
    assert.equal(worker.getOutput().includes(RELAY_TOKEN), false);
  } finally {
    await worker.stop();
    await h.close();
  }
});

test('R3 item 4: worker renewal backs off, caps, resets after success, and exits promptly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-agent-renewal-'));
  const healthFile = join(dir, 'health');
  try {
    writeFileSync(healthFile, '1');
    const failing = startWorker(
      scriptedWorkerEnv('http://127.0.0.1:1/api/relay', healthFile, {
        WB_AGENT_BACKOFF_BASE_MS: '100',
        WB_AGENT_RELAY_TIMEOUT_MS: '500',
      })
    );
    try {
      await waitFor(() => (existsSync(healthFile) ? null : true), 1500);
    } finally {
      await failing.stop();
    }

    writeFileSync(healthFile, '1');
    const relay = await startScriptedRelay({
      catalogStatuses: [200, 500, 500, 500, 500, 200, 500, 200],
      firstCatalogDelayMs: 160,
      takeDelayMs: 80,
    });
    const worker = startWorker(
      scriptedWorkerEnv(relay.baseUrl, healthFile, {
        WB_AGENT_CATALOG_INTERVAL_MS: '900',
        WB_AGENT_BACKOFF_BASE_MS: '150',
        WB_AGENT_BACKOFF_MAX_MS: '600',
      })
    );
    try {
      await waitFor(() => (readHealthFile(healthFile) === null ? true : null), 1400);
      const initialTimestamp = await waitFor(async () => {
        const first = relay.records[0];
        if (!first || first.completedAt === 0) return null;
        return readHealthFile(healthFile);
      }, 3000);
      assert.ok(initialTimestamp);
      await Promise.race([
        relay.done,
        sleep(12000).then(() => {
          throw new Error('renewal sequence timed out');
        }),
      ]);
      const finalTimestamp = await waitFor(async () => {
        const value = readHealthFile(healthFile);
        return value && value > initialTimestamp ? value : null;
      }, 1500);
      assert.ok(finalTimestamp && finalTimestamp > initialTimestamp);
      const beforeStop = Date.now();
      await worker.stop();
      const stopElapsed = Date.now() - beforeStop;
      assert.ok(stopElapsed < 650, `worker exit took ${stopElapsed}ms while waiting to renew`);
      assert.deepEqual(
        relay.records.map((r) => r.status),
        [200, 500, 500, 500, 500, 200, 500, 200]
      );
      const intervals = relay.records.slice(1).map((record, index) => {
        const previous = relay.records[index]!;
        return record.arrivedAt - previous.completedAt;
      });
      const expected = [900, 150, 300, 600, 600, 900, 150];
      for (let i = 0; i < expected.length; i += 1) {
        const actual = intervals[i]!;
        const want = expected[i]!;
        assert.ok(
          actual >= want - 40 && actual <= want + 80,
          `renewal interval ${i}: got ${actual}ms, expected around ${want}ms`
        );
      }
    } finally {
      await worker.stop();
      await relay.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 item 4: worker refreshes health timestamp on 409 re-registration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-agent-reregister-'));
  const healthFile = join(dir, 'health');
  const relay = await startScriptedRelay({
    catalogStatuses: [200, 200],
    takeReject409Once: true,
    take409DelayMs: 160,
    takeDelayMs: 100,
  });
  const worker = startWorker(
    scriptedWorkerEnv(relay.baseUrl, healthFile, { WB_AGENT_CATALOG_INTERVAL_MS: '5000' })
  );
  try {
    const initialTimestamp = await waitFor(async () => {
      const first = relay.records[0];
      if (!first || first.completedAt === 0) return null;
      return readHealthFile(healthFile);
    }, 3000);
    assert.ok(initialTimestamp);
    await waitFor(async () => {
      const second = relay.records[1];
      if (!second || second.completedAt === 0) return null;
      const value = readHealthFile(healthFile);
      return value && value > initialTimestamp ? value : null;
    }, 3000);
    assert.equal(relay.records.length, 2);
  } finally {
    await worker.stop();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 item 4: worker without configuration exits cleanly and defaults learning timeout below 60s', async () => {
  const mod = (await import(pathToFileURL(WORKER_PATH).href)) as {
    loadConfig: (env: Record<string, string>) => {
      learningTimeoutMs: number;
      heartbeatIntervalMs: number;
      instanceId: string;
      catalogIntervalMs: number;
      backoffBaseMs: number;
      backoffMaxMs: number;
      healthFile: string;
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
  assert.equal(cfg.catalogIntervalMs, 20_000);
  assert.equal(cfg.backoffBaseMs, 500);
  assert.equal(cfg.backoffMaxMs, 10_000);
  assert.equal(cfg.healthFile, '');
  assert.match(cfg.instanceId, /^[A-Za-z0-9._-]{16,64}$/);
  assert.equal(mod.loadConfig({
    WB_RELAY_BASE_URL: 'http://127.0.0.1:1/api/relay',
    WB_AGENT_KEY: 'placeholder-token',
    WB_MODEL_BASE_URL: 'http://127.0.0.1:2/v1',
    WB_MODEL: 'm',
  }).learningTimeoutMs, 55_000);
  for (const [raw, expected] of [
    ['', 55_000],
    ['50', 50],
    ['200', 200],
    ['55000', 55_000],
    ['55001', 55_000],
    ['90000', 55_000],
  ] as const) {
    const configured = mod.loadConfig({
      WB_RELAY_BASE_URL: 'http://127.0.0.1:1/api/relay',
      WB_AGENT_KEY: 'placeholder-token',
      WB_MODEL_BASE_URL: 'http://127.0.0.1:2/v1',
      WB_MODEL: 'm',
      WB_AGENT_LEARNING_TIMEOUT_MS: raw,
    });
    assert.equal(configured.learningTimeoutMs, expected, `learning timeout ${raw || 'empty'}`);
  }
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

test('worker stop helper resolves for signal-terminated children and is idempotent', { timeout: 10_000 }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir() },
    stdio: 'ignore',
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  await stopChildProcess(child);
  await exited;
  assert.ok(childExited(child), 'child must be marked exited via exitCode or signalCode');
  await stopChildProcess(child);
});
