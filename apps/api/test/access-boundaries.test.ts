import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { serve } from '@hono/node-server';
import {
  can,
  hasAgentTokenScope,
  type Actor,
  type Permission,
  type User,
} from '@workbench/shared';
import { createApiApp, createRelayInternalApp } from '../src/app.js';
import { RelayBridge, normalizeRelayStage, sanitizeUpstreamErrorText } from '../src/ai/relay-bridge.js';
import {
  LocalAgentBridge,
  fetchPinnedOutbound,
  normalizeLocalAgentConfig,
  readLocalAgentConfig,
  resolveDefaultLocalAgentDeploymentPolicy,
  validateOutboundUrl,
  validateOutboundUrlResolved,
} from '../src/ai/local-agent-bridge.js';
import { createActionEngine } from '../src/actions/engine.js';
import {
  authenticatePasswordLogin,
  createSession,
  createUser,
  createUserApiToken,
  refreshActorFromDb,
  resolveBearerTokenActor,
  resolveSessionActor,
  SESSION_COOKIE_NAME,
  validateActorSession,
} from '../src/auth/service.js';
import { openDatabase, purgeLegacySensitiveIdempotencyCache } from '../src/db/client.js';
import { DomainError, mapUserRow } from '../src/db/repositories.js';
import { runSiyuanSyncTick } from '../src/jobs/scheduler.js';
import {
  loadLegacyModule,
  resolveLegacyModulePath,
} from '../src/legacy-adapters/state-projection.js';
import { sanitizeVoiceError } from '../src/routes/voice.js';
import { projectSettingsForActor } from '../src/routes/workspace-shared.js';
import { SseHub, type SseEvent } from '../src/sse/hub.js';

const V3_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FIXTURE_DIR = fileURLToPath(new URL('./fixtures', import.meta.url));

function makeTempDir(prefix = 'wb-access-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function actorFromUser(
  user: User,
  overrides: Partial<Actor> = {}
): Actor {
  return {
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    moduleFlags: user.moduleFlags,
    aiPolicy: user.aiPolicy,
    authType: 'session',
    allowDirectWrite: user.aiPolicy.directWrite,
    ...overrides,
  };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function jsonHeaders(token?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(token ? bearer(token) : {}),
  };
}

async function postAction(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  token: string,
  name: string,
  payload: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
    method: 'POST',
    headers: jsonHeaders(token),
    body: JSON.stringify({ via: 'web', payload, ...extra }),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function getJson(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  path: string,
  token: string
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const res = await app.request(`http://127.0.0.1${path}`, { headers: bearer(token) });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: res.status, body, text };
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('failed to allocate loopback port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startAppServer(app: { fetch: (req: Request) => Response | Promise<Response> }): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = serve(
    { fetch: app.fetch, hostname: '127.0.0.1', port: 0 },
    () => {
      // listening callback
    }
  );
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeRelayEndpoints(prefix: string): Array<{
  name: string;
  path: string;
  method: string;
  body?: Record<string, unknown>;
}> {
  return [
    { name: 'status', path: `${prefix}/status`, method: 'GET' },
    { name: 'catalog', path: `${prefix}/catalog`, method: 'POST', body: { models: [] } },
    { name: 'take', path: `${prefix}/take?waitMs=0`, method: 'POST' },
    {
      name: 'heartbeat',
      path: `${prefix}/heartbeat`,
      method: 'POST',
      body: { id: 'missing-task', session: 'a'.repeat(64) },
    },
    {
      name: 'reply',
      path: `${prefix}/reply`,
      method: 'POST',
      body: { id: 'missing-task', session: 'a'.repeat(64), text: 'synthetic reply' },
    },
  ];
}

async function callRelay(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  endpoint: ReturnType<typeof makeRelayEndpoints>[number],
  headers: Record<string, string>,
  suffix = ''
): Promise<{ status: number; body: Record<string, unknown> }> {
  const init: RequestInit = {
    method: endpoint.method,
    headers: { ...headers },
  };
  if (endpoint.body) {
    init.headers = { 'content-type': 'application/json', ...headers };
    init.body = JSON.stringify(endpoint.body);
  }
  const res = await app.request(`http://127.0.0.1${endpoint.path}${suffix}`, init);
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: res.status, body };
}

test('Access boundaries: relay requires explicit Bearer on both mounts, all five routes, and never degrades', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const token = 'synthetic-relay-token-9f3a7c';
  const missingConfigs: Array<string | undefined> = [undefined, '', '   '];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    for (const configured of missingConfigs) {
      const relayBridge = new RelayBridge({ defaultTimeoutMs: 2_000 });
      const main = createApiApp({
        db,
        relayBridge,
        relayAgentToken: configured,
      });
      const internal = createRelayInternalApp({ relayBridge, agentToken: configured });
      try {
        for (const [mountName, app, prefix] of [
          ['main', main.app, '/api/relay'],
          ['internal', internal, ''],
        ] as const) {
          for (const endpoint of makeRelayEndpoints(prefix)) {
            const res = await callRelay(app, endpoint, {});
            assert.equal(
              res.status,
              503,
              `${mountName} ${endpoint.name} missing config (${JSON.stringify(configured)}) must be 503`
            );
            assert.equal(res.body.code, 'relay_auth_not_configured');
          }
        }
      } finally {
        relayBridge.close();
      }
    }
    const relayWarnings = warnings.filter((w) => w.includes('[workbench-v3-relay]'));
    assert.equal(relayWarnings.length, 1, 'missing relay token warning must be logged once');
    assert.equal(relayWarnings[0]?.includes(token), false);

    const relayBridge = new RelayBridge({ defaultTimeoutMs: 2_000 });
    const main = createApiApp({ db, relayBridge, relayAgentToken: token });
    const internal = createRelayInternalApp({ relayBridge, agentToken: token });
    const badAuthCases: Array<{ name: string; headers: Record<string, string>; suffix?: string }> = [
      { name: 'missing', headers: {} },
      { name: 'empty', headers: { authorization: '' } },
      { name: 'blank-bearer', headers: { authorization: 'Bearer ' } },
      { name: 'wrong', headers: { authorization: 'Bearer wrong-synthetic-token' } },
      { name: 'double-space', headers: { authorization: `Bearer  ${token}` } },
      { name: 'extra-token', headers: { authorization: `Bearer ${token} extra` } },
      { name: 'basic', headers: { authorization: 'Basic c3ludGhldGljOnBhc3M=' } },
      { name: 'prefix', headers: { authorization: `Bearer ${token}-suffix` } },
      { name: 'query-token', headers: {}, suffix: `?token=${encodeURIComponent(token)}` },
      { name: 'cookie', headers: { cookie: `wb_session=${token}` } },
      { name: 'standalone-header', headers: { 'x-workbench-standalone': token } },
    ];
    try {
      for (const [mountName, app, prefix] of [
        ['main', main.app, '/api/relay'],
        ['internal', internal, ''],
      ] as const) {
        for (const endpoint of makeRelayEndpoints(prefix)) {
          for (const bad of badAuthCases) {
            const suffix =
              bad.suffix ??
              (endpoint.path.includes('?')
                ? `&token=${encodeURIComponent(token)}`
                : '');
            const res = await callRelay(app, endpoint, bad.headers, suffix);
            assert.equal(
              res.status,
              401,
              `${mountName} ${endpoint.name} ${bad.name} must be 401`
            );
            assert.equal(res.body.code, 'unauthorized');
          }
          const okRes = await callRelay(app, endpoint, bearer(token));
          const expectedStatus: Record<string, number> = {
            status: 200,
            catalog: 200,
            take: 204,
            heartbeat: 404,
            reply: 404,
          };
          assert.equal(
            okRes.status,
            expectedStatus[endpoint.name],
            `${mountName} ${endpoint.name} with valid Bearer`
          );
        }
      }
      // Dual-port isolation: main web mount physically 404s relay paths.
      const isolated = createApiApp({
        db,
        relayBridge,
        relayAgentToken: token,
        mountRelayOnMainApp: false,
      });
      const isolatedRes = await isolated.app.request('http://127.0.0.1/api/relay/status', {
        headers: bearer(token),
      });
      assert.equal(isolatedRes.status, 404);
      isolated.relayBridge.close();
    } finally {
      relayBridge.close();
    }
  } finally {
    console.warn = originalWarn;
    db.close();
  }
});

async function spawnIndex(env: Record<string, string>): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
}> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/index.ts'], {
    cwd: V3_ROOT,
    env: {
      ...process.env,
      WB_HOST: '127.0.0.1',
      WB_NEWS_DELIVERY: 'disabled',
      WB_DISABLE_PATROL: '1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  const result = await Promise.race([
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error(`child did not exit in time\n${output}`));
      }, 12_000)
    ),
  ]);
  return { ...result, output };
}

test('Access boundaries: invalid/same relay port and bind failure exit non-zero without leaking token', async () => {
  const tmpDir = makeTempDir('wb-access-relay-');
  const token = 'synthetic-relay-secret-4c1e8b';
  try {
    const webPort = await getFreePort();
    const baseEnv = {
      WB_PORT: String(webPort),
      WB_DB_PATH: join(tmpDir, 'invalid.sqlite'),
      WB_RELAY_AGENT_TOKEN: token,
    };

    const invalid = await spawnIndex({ ...baseEnv, WB_RELAY_PORT: 'not-a-port' });
    assert.equal(invalid.code, 1);
    assert.match(invalid.output, /Invalid WB_RELAY_PORT/);
    assert.equal(invalid.output.includes('not-a-port'), false);
    assert.equal(invalid.output.includes(token), false);

    const same = await spawnIndex({
      ...baseEnv,
      WB_DB_PATH: join(tmpDir, 'same.sqlite'),
      WB_RELAY_PORT: String(webPort),
    });
    assert.equal(same.code, 1);
    assert.match(same.output, /WB_RELAY_PORT must not equal WB_PORT/);
    assert.equal(same.output.includes(token), false);

    const occupied = createNetServer();
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      occupied.once('error', reject);
      occupied.listen(0, '127.0.0.1', () => {
        const addr = occupied.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('failed to bind occupied port'));
          return;
        }
        resolve(addr.port);
      });
    });
    try {
      const relayWebPort = await getFreePort();
      const bindFail = await spawnIndex({
        WB_PORT: String(relayWebPort),
        WB_RELAY_PORT: String(occupiedPort),
        WB_DB_PATH: join(tmpDir, 'bind.sqlite'),
        WB_RELAY_AGENT_TOKEN: token,
      });
      assert.equal(bindFail.code, 1);
      assert.match(bindFail.output, /failed to start/i);
      assert.equal(bindFail.output.includes(token), false);
    } finally {
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

function connectSse(baseUrl: string, token: string): {
  events: Array<{ event: string; data: unknown }>;
  ready: Promise<void>;
  closed: () => boolean;
  close: () => void;
  waitFor: (predicate: (e: { event: string; data: unknown }) => boolean, ms?: number) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
} {
  const controller = new AbortController();
  const events: Array<{ event: string; data: unknown }> = [];
  let closed = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void (async () => {
    try {
      const res = await fetch(`${baseUrl}/api/stream`, {
        headers: bearer(token),
        signal: controller.signal,
      });
      if (res.status !== 200 || !res.body) {
        rejectReady(new Error(`SSE connect failed with status ${res.status}`));
        return;
      }
      resolveReady();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = 'message';
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            let parsed: unknown = dataLines.join('\n');
            try {
              parsed = JSON.parse(String(parsed));
            } catch {
              // keep raw
            }
            events.push({ event, data: parsed });
          }
          idx = buffer.indexOf('\n\n');
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        rejectReady(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      closed = true;
    }
  })();
  return {
    events,
    ready,
    closed: () => closed,
    close: () => controller.abort(),
    waitFor: async (predicate, ms = 3_000) => {
      const start = Date.now();
      while (Date.now() - start < ms) {
        if (events.some(predicate)) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`SSE event timeout; got ${JSON.stringify(events.map((e) => e.event))}`);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

test('Access boundaries: restricted SSE filters events and closes on token revocation', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'access-sse-user',
    password: 'synthetic-pass-sse',
    role: 'member',
  });
  const widgetTok = createUserApiToken(db, {
    userId: user.id,
    name: 'widget-stream',
    scopes: ['widget:rw'],
    allowDirectWrite: false,
  });
  const agentTok = createUserApiToken(db, {
    userId: user.id,
    name: 'agent-stream',
    scopes: ['agent:read'],
    allowDirectWrite: false,
  });
  const sseHub = new SseHub();
  const { app } = createApiApp({ db, sseHub });
  const server = await startAppServer(app);
  const ts = new Date().toISOString();
  const mutation = (entityId: string): SseEvent => ({
    type: 'mutation',
    actionName: 'task.create',
    entityType: 'task',
    entityId,
    actorId: user.id,
    timestamp: ts,
  });
  const reminder: SseEvent = {
    type: 'calendar.reminder',
    eventId: 'evt_sse_1',
    title: '合成提醒',
    startDate: '2026-12-27',
    startTime: '09:00',
    minutesBefore: 10,
    summaryZh: '日程提醒',
    timestamp: ts,
  };
  const patrol: SseEvent = {
    type: 'patrol.morning_ready',
    date: '2026-12-27',
    summaryZh: '晨间摘要',
    timestamp: ts,
  };
  const patrolEod: SseEvent = {
    type: 'patrol.eod_ready',
    date: '2026-12-27',
    summaryZh: '晚间摘要',
    timestamp: ts,
  };
  const aiJob: SseEvent = {
    type: 'ai.job_progress',
    jobId: 'job_sse_1',
    scopeId: 'global',
    status: 'running',
    stage: 'thinking',
    detail: '合成进度',
    round: 1,
    elapsedMs: 10,
    timestamp: ts,
  };

  const widgetStream = connectSse(server.baseUrl, widgetTok.plainToken);
  const agentStream = connectSse(server.baseUrl, agentTok.plainToken);
  try {
    await Promise.all([widgetStream.ready, agentStream.ready]);
    await Promise.all([
      widgetStream.waitFor((e) => e.event === 'connected'),
      agentStream.waitFor((e) => e.event === 'connected'),
    ]);

    sseHub.broadcastToUsers([user.id], mutation('tsk_sse_1'));
    sseHub.broadcastToUsers([user.id], reminder);
    sseHub.broadcastToUsers([user.id], patrol);
    sseHub.broadcastToUsers([user.id], aiJob);
    await Promise.all([
      widgetStream.waitFor((e) => e.event === 'mutation'),
      widgetStream.waitFor((e) => e.event === 'calendar.reminder'),
      widgetStream.waitFor((e) => e.event === 'patrol.morning_ready'),
      agentStream.waitFor((e) => e.event === 'mutation'),
      agentStream.waitFor((e) => e.event === 'calendar.reminder'),
    ]);
    // Restricted credentials only receive minimal invalidation/notification projections.
    const widgetMutationData = widgetStream.events.find((e) => e.event === 'mutation')?.data as
      | Record<string, unknown>
      | undefined;
    assert.ok(widgetMutationData);
    assert.equal(widgetMutationData.actionName, 'invalidate');
    assert.equal(widgetMutationData.entityType, 'invalidation');
    assert.equal(widgetMutationData.entityId, '');
    assert.equal(widgetMutationData.actorId, '');
    assert.equal(widgetStream.events.some((e) => JSON.stringify(e.data).includes('tsk_sse_1')), false);
    const agentMutationData = agentStream.events.find((e) => e.event === 'mutation')?.data as
      | Record<string, unknown>
      | undefined;
    assert.ok(agentMutationData);
    assert.equal(agentMutationData.actionName, 'invalidate');
    assert.equal(agentStream.events.some((e) => JSON.stringify(e.data).includes('tsk_sse_1')), false);
    const widgetReminderData = widgetStream.events.find((e) => e.event === 'calendar.reminder')
      ?.data as Record<string, unknown> | undefined;
    assert.ok(widgetReminderData);
    assert.deepEqual(
      Object.keys(widgetReminderData).sort(),
      ['eventId', 'minutesBefore', 'startDate', 'startTime', 'summaryZh', 'timestamp', 'title', 'type']
    );
    const widgetPatrolData = widgetStream.events.find((e) => e.event === 'patrol.morning_ready')
      ?.data as Record<string, unknown> | undefined;
    assert.ok(widgetPatrolData);
    assert.deepEqual(
      Object.keys(widgetPatrolData).sort(),
      ['date', 'summaryZh', 'timestamp', 'type']
    );

    await widgetStream.sleep(120);
    assert.equal(
      widgetStream.events.some((e) => e.event === 'ai.job_progress'),
      false,
      'widget:rw must not receive AI job events'
    );
    assert.equal(
      agentStream.events.some(
        (e) => e.event === 'ai.job_progress' || e.event.startsWith('patrol.')
      ),
      false,
      'agent:read must not receive AI chat or host patrol events'
    );
    sseHub.broadcastToUsers([user.id], patrolEod);
    await widgetStream.waitFor((e) => e.event === 'patrol.eod_ready');

    // Token revocation must close the live stream on the next send.
    const actorBefore = resolveBearerTokenActor(db, widgetTok.plainToken);
    assert.ok(actorBefore);
    assert.equal(validateActorSession(db, actorBefore, undefined), true);
    db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      widgetTok.id
    );
    assert.equal(validateActorSession(db, actorBefore, undefined), false);
    const changedActor = { ...actorBefore, allowDirectWrite: true };
    assert.equal(validateActorSession(db, changedActor, undefined), false);
    sseHub.broadcastToUsers([user.id], mutation('tsk_sse_revoked'));
    const closeStart = Date.now();
    while (!widgetStream.closed() && Date.now() - closeStart < 2_000) {
      await widgetStream.sleep(20);
    }
    assert.equal(widgetStream.closed(), true, 'revoked token SSE stream must close');
    assert.equal(
      widgetStream.events.some(
        (e) =>
          e.event === 'mutation' &&
          (e.data as { entityId?: string } | null)?.entityId === 'tsk_sse_revoked'
      ),
      false,
      'revoked stream must not receive further events'
    );
  } finally {
    widgetStream.close();
    agentStream.close();
    await new Promise((r) => setTimeout(r, 50));
    await server.close();
    db.close();
  }
});

test('Access boundaries: token idempotency 400, legacy cache purge count-only, replay revalidates permissions/resources', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const user = createUser(db, {
      username: 'access-idem-user',
      password: 'synthetic-pass-idem',
      role: 'member',
      aiPolicy: { directWrite: true },
    });
    const sa = createUser(db, {
      username: 'access-idem-sa',
      password: 'synthetic-pass-idem-sa',
      role: 'super_admin',
    });
    const engine = createActionEngine(db, new SseHub());

    // Legacy sensitive idempotency cache is purged by action_name with count-only warning.
    const legacySecret = 'synthetic-legacy-token-response-71bd';
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO idempotency_keys (user_id, idempotency_key, action_name, fingerprint, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      sa.id,
      'legacy-token-key',
      'user.token.create',
      'fp-legacy-token',
      JSON.stringify({ ok: true, data: { token: { plainToken: legacySecret } } }),
      ts
    );
    db.prepare(
      `INSERT INTO idempotency_keys (user_id, idempotency_key, action_name, fingerprint, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      sa.id,
      'keep-project-key',
      'project.create',
      'fp-keep-project',
      JSON.stringify({ ok: true, data: { project: { id: 'prj_keep' } } }),
      ts
    );
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const purged = purgeLegacySensitiveIdempotencyCache(db);
      assert.equal(purged, 1);
      assert.equal(purgeLegacySensitiveIdempotencyCache(db), 0);
    } finally {
      console.warn = originalWarn;
    }
    const remaining = (
      db
        .prepare('SELECT action_name, idempotency_key FROM idempotency_keys ORDER BY idempotency_key')
        .all() as Array<{ action_name: string; idempotency_key: string }>
    ).map((row) => ({ ...row }));
    assert.deepEqual(remaining, [
      { action_name: 'project.create', idempotency_key: 'keep-project-key' },
    ]);
    assert.ok(warnings.some((w) => w.includes('removed 1 legacy sensitive idempotency')));
    assert.equal(warnings.some((w) => w.includes(legacySecret)), false);

    // user.token.create with idempotencyKey is rejected 400 before reading cache.
    const cachedSecret = 'synthetic-cached-token-response-92ca';
    db.prepare(
      `INSERT INTO idempotency_keys (user_id, idempotency_key, action_name, fingerprint, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      sa.id,
      'blocked-token-key',
      'user.token.create',
      'fp-blocked-token',
      JSON.stringify({ ok: true, data: { token: { plainToken: cachedSecret } } }),
      ts
    );
    const saActor = actorFromUser(sa, { allowDirectWrite: true });
    assert.throws(
      () =>
        engine.execute({
          actionName: 'user.token.create',
          actor: saActor,
          via: 'web',
          idempotencyKey: 'blocked-token-key',
          payload: { name: 'blocked-token', scopes: ['full'], allowDirectWrite: false },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 400
    );
    const tokens = db
      .prepare("SELECT COUNT(*) AS c FROM api_tokens WHERE name = 'blocked-token'")
      .get() as { c: number };
    assert.equal(Number(tokens.c), 0);

    // Cached replay revalidates current permission: member -> guest loses project.create.
    const memberActor = actorFromUser(user, { allowDirectWrite: true });
    const created = engine.execute({
      actionName: 'project.create',
      actor: memberActor,
      via: 'web',
      idempotencyKey: 'idem-project-create',
      payload: { name: '权限复核项目' },
    });
    assert.ok(created.data.project);
    assert.throws(
      () =>
        engine.execute({
          actionName: 'project.create',
          actor: { ...memberActor, role: 'guest' },
          via: 'web',
          idempotencyKey: 'idem-project-create',
          payload: { name: '权限复核项目' },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );

    // Cached replay revalidates resource existence: deleted task cannot be replayed.
    const taskCreated = engine.execute({
      actionName: 'task.create',
      actor: memberActor,
      via: 'web',
      payload: { title: '将被删除的任务' },
    });
    const taskId = (taskCreated.data.task as { id: string }).id;
    engine.execute({
      actionName: 'task.update',
      actor: memberActor,
      via: 'web',
      idempotencyKey: 'idem-task-update',
      payload: { id: taskId, note: '缓存备注' },
    });
    engine.execute({
      actionName: 'task.delete',
      actor: memberActor,
      via: 'web',
      payload: { id: taskId },
    });
    assert.throws(
      () =>
        engine.execute({
          actionName: 'task.update',
          actor: memberActor,
          via: 'web',
          idempotencyKey: 'idem-task-update',
          payload: { id: taskId, note: '缓存备注' },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 404
    );
  } finally {
    db.close();
  }
});

test('Access boundaries: restricted token projections hide sensitive settings and host metadata', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'access-settings-user',
    password: 'synthetic-pass-settings',
    role: 'super_admin',
  });
  const gatewaySecret = 'synthetic-local-gateway-secret-a81d';
  const voiceSecret = 'synthetic-voice-secret-b72e';
  const ts = new Date().toISOString();
  const insertSetting = db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at) VALUES (?, ?, ?, ?)`
  );
  insertSetting.run(
    user.id,
    'local_agent_config',
    JSON.stringify({
      mode: 'openai_compat',
      name: '本机网关',
      endpoint: 'http://127.0.0.1:12345/v1',
      model: 'local-model',
      localToken: gatewaySecret,
      cliBin: '',
    }),
    ts
  );
  insertSetting.run(
    user.id,
    'voice_stt',
    JSON.stringify({
      enabled: true,
      baseUrl: 'http://127.0.0.1:12346/v1',
      apiKey: voiceSecret,
      model: 'whisper-1',
      language: 'zh-CN',
    }),
    ts
  );
  insertSetting.run(user.id, 'stage_templates', JSON.stringify({ 通用项目: ['进行中'] }), ts);
  insertSetting.run(user.id, 'work_schedule', JSON.stringify({ start: '09:00', end: '18:00' }), ts);
  insertSetting.run(user.id, 'patrol_prefs', JSON.stringify({ morning: true }), ts);
  insertSetting.run(
    user.id,
    'desktop_notifications',
    JSON.stringify({ enabled: false, meetingBefore10m: true, eodReady: true }),
    ts
  );
  insertSetting.run(
    user.id,
    'private_custom_setting',
    JSON.stringify({ note: 'synthetic-private-setting-value' }),
    ts
  );

  const widgetTok = createUserApiToken(db, {
    userId: user.id,
    name: 'widget-settings',
    scopes: ['widget:rw'],
    allowDirectWrite: false,
  });
  const agentTok = createUserApiToken(db, {
    userId: user.id,
    name: 'agent-settings',
    scopes: ['agent:read'],
    allowDirectWrite: false,
  });
  const fullTok = createUserApiToken(db, {
    userId: user.id,
    name: 'full-settings',
    scopes: ['full'],
    allowDirectWrite: false,
  });
  const relayBridge = new RelayBridge({ defaultTimeoutMs: 2_000 });
  relayBridge.updateCatalog({
    defaultModel: 'acme/chat',
    models: [{ id: 'acme/chat', label: 'Acme Chat', group: 'mock' }],
    agent: { name: 'Synthetic Worker', driver: 'mock', version: '1.0.0', host: 'synthetic-host' },
  });
  const { app } = createApiApp({
    db,
    relayBridge,
    localAgentDeployment: { mode: 'standalone', allowLoopbackHttp: true, allowCli: true },
  });
  try {
    for (const tok of [widgetTok, agentTok]) {
      const boot = await getJson(app, '/api/bootstrap', tok.plainToken);
      assert.equal(boot.status, 403);
      assert.equal(boot.body.code, 'forbidden');
    }
    const fullBoot = await getJson(app, '/api/bootstrap', fullTok.plainToken);
    assert.equal(fullBoot.status, 200);
    assert.equal(fullBoot.text.includes(gatewaySecret), false);
    assert.equal(fullBoot.text.includes(voiceSecret), false);
    const fullSettings = fullBoot.body.settings as Record<string, unknown>;
    const localCfg = fullSettings.local_agent_config as Record<string, unknown>;
    // Full API token is not a desktop-auth context: standalone local bridge config stays hidden.
    assert.equal(localCfg.hasLocalToken, false);
    assert.equal(localCfg.endpoint, '');
    assert.equal(fullBoot.text.includes('127.0.0.1:12345'), false);
    assert.equal((fullSettings.voice_stt as Record<string, unknown>).hasApiKey, true);

    for (const tok of [widgetTok, agentTok]) {
      const restrictedVoice = await getJson(app, '/api/voice/status', tok.plainToken);
      assert.equal(restrictedVoice.status, 200);
      assert.deepEqual(
        Object.keys(restrictedVoice.body.voice as Record<string, unknown>).sort(),
        ['configured', 'enabled']
      );
      assert.equal(restrictedVoice.text.includes('127.0.0.1:12346'), false);
      assert.equal(restrictedVoice.text.includes(voiceSecret), false);
    }
    const fullVoice = await getJson(app, '/api/voice/status', fullTok.plainToken);
    assert.equal(fullVoice.status, 200);
    assert.equal(
      (fullVoice.body.voice as Record<string, unknown>).baseUrl,
      'http://127.0.0.1:12346/v1'
    );

    const widgetSettings = await getJson(app, '/api/settings', widgetTok.plainToken);
    assert.equal(widgetSettings.status, 200);
    const widgetProjection = widgetSettings.body.settings as Record<string, unknown>;
    assert.deepEqual(Object.keys(widgetProjection), ['desktop_notifications']);
    assert.equal(widgetSettings.text.includes(gatewaySecret), false);
    assert.equal(widgetSettings.text.includes(voiceSecret), false);

    const agentSettings = await getJson(app, '/api/settings', agentTok.plainToken);
    assert.equal(agentSettings.status, 200);
    const agentProjection = agentSettings.body.settings as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(agentProjection).sort(),
      ['desktop_notifications', 'patrol_prefs', 'stage_templates', 'work_schedule']
    );
    assert.equal(agentSettings.text.includes(gatewaySecret), false);
    assert.equal(agentSettings.text.includes(voiceSecret), false);

    const agentRouteWidget = await getJson(app, '/api/agent/settings', widgetTok.plainToken);
    assert.equal(agentRouteWidget.status, 403);
    const agentRouteAgent = await getJson(app, '/api/agent/settings', agentTok.plainToken);
    assert.equal(agentRouteAgent.status, 200);
    const agentRouteProjection = agentRouteAgent.body.settings as Record<string, unknown>;
    assert.equal('local_agent_config' in agentRouteProjection, false);
    assert.equal('voice_stt' in agentRouteProjection, false);
    assert.equal(agentRouteAgent.text.includes(gatewaySecret), false);

    const widgetAgentCapability = await getJson(app, '/api/agent/capability', widgetTok.plainToken);
    assert.equal(widgetAgentCapability.status, 403);
    const agentCapability = await getJson(app, '/api/agent/capability', agentTok.plainToken);
    assert.equal(agentCapability.status, 200);
    const agentStatus = await getJson(app, '/api/agent/status', agentTok.plainToken);
    assert.equal(agentStatus.status, 200);
    assert.equal(agentStatus.body.directWriteEnabled, false);

    for (const path of ['/api/inbox', '/api/changes', '/api/agent/inbox']) {
      const widgetRes = await getJson(app, path, widgetTok.plainToken);
      assert.equal(widgetRes.status, 403, `widget token must be denied ${path}`);
      const agentRes = await getJson(app, path, agentTok.plainToken);
      assert.equal(agentRes.status, 200, `agent:read token may read ${path}`);
    }

    const widgetAi = await getJson(app, '/api/settings/ai', widgetTok.plainToken);
    assert.equal(widgetAi.status, 403);
    const agentAi = await getJson(app, '/api/settings/ai', agentTok.plainToken);
    assert.equal(agentAi.status, 200);
    assert.equal(agentAi.body.localAgent, null);
    const agentConnected = agentAi.body.connectedAgent as Record<string, unknown> | null;
    assert.ok(agentConnected);
    assert.equal('host' in agentConnected, false);
    assert.equal(agentAi.text.includes('synthetic-host'), false);
    assert.equal(agentAi.text.includes(gatewaySecret), false);
    const agentCatalog = agentAi.body.catalog as {
      agent?: Record<string, unknown> | null;
    };
    assert.ok(agentCatalog.agent);
    assert.equal('host' in agentCatalog.agent!, false);

    const fullAi = await getJson(app, '/api/settings/ai', fullTok.plainToken);
    assert.equal(fullAi.status, 200);
    assert.ok(fullAi.body.localAgent);
    const fullConnected = fullAi.body.connectedAgent as Record<string, unknown>;
    assert.equal(fullConnected.host, undefined);
    assert.equal(typeof fullConnected.agentDisplayName, 'string');
    assert.equal(fullAi.text.includes(gatewaySecret), false);
    assert.equal(fullAi.text.includes(voiceSecret), false);

    const agentModels = await getJson(app, '/api/ai/models', agentTok.plainToken);
    assert.equal(agentModels.status, 200);
    const agentModelsConnected = agentModels.body.connectedAgent as Record<string, unknown> | null;
    assert.ok(agentModelsConnected);
    assert.equal('host' in agentModelsConnected, false);
    assert.equal(agentModels.text.includes('synthetic-host'), false);
  } finally {
    relayBridge.close();
    db.close();
  }
});

test('Access boundaries: direct-write preference/credential split, sync-ical gate, and legacy 503 without paths', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const memberNoPref = createUser(db, {
      username: 'access-member-nopref',
      password: 'synthetic-pass-nopref',
      role: 'member',
    });
    const memberPref = createUser(db, {
      username: 'access-member-pref',
      password: 'synthetic-pass-pref',
      role: 'member',
      aiPolicy: { directWrite: true },
    });
    const sa = createUser(db, {
      username: 'access-sa-direct',
      password: 'synthetic-pass-sa-direct',
      role: 'super_admin',
    });
    const tokFlagOnly = createUserApiToken(db, {
      userId: memberNoPref.id,
      name: 'flag-only',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const tokPrefNoFlag = createUserApiToken(db, {
      userId: memberPref.id,
      name: 'pref-no-flag',
      scopes: ['full'],
      allowDirectWrite: false,
    });
    const tokPrefFlag = createUserApiToken(db, {
      userId: memberPref.id,
      name: 'pref-and-flag',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const tokAgentApplyPrefOff = createUserApiToken(db, {
      userId: memberNoPref.id,
      name: 'agent-apply-pref-off',
      scopes: ['agent:apply'],
      allowDirectWrite: true,
    });
    const tokAgentRead = createUserApiToken(db, {
      userId: sa.id,
      name: 'sa-agent-read',
      scopes: ['agent:read'],
      allowDirectWrite: false,
    });
    const tokAgentReadFlag = createUserApiToken(db, {
      userId: sa.id,
      name: 'sa-agent-read-flag',
      scopes: ['agent:read'],
      allowDirectWrite: true,
    });
    const tokSaNoFlag = createUserApiToken(db, {
      userId: sa.id,
      name: 'sa-no-flag',
      scopes: ['full'],
      allowDirectWrite: false,
    });
    const tokSaFlag = createUserApiToken(db, {
      userId: sa.id,
      name: 'sa-flag',
      scopes: ['full'],
      allowDirectWrite: true,
    });

    const actorFlagOnly = resolveBearerTokenActor(db, tokFlagOnly.plainToken);
    const actorPrefNoFlag = resolveBearerTokenActor(db, tokPrefNoFlag.plainToken);
    const actorPrefFlag = resolveBearerTokenActor(db, tokPrefFlag.plainToken);
    const actorAgentApplyPrefOff = resolveBearerTokenActor(db, tokAgentApplyPrefOff.plainToken);
    assert.ok(actorFlagOnly && actorPrefNoFlag && actorPrefFlag && actorAgentApplyPrefOff);
    // Chat direct-write = scope × token flag × admin limit ∩ account preference:
    // a full token with direct-write flag is still blocked when the account preference is off.
    assert.equal(can(actorFlagOnly, 'ai.direct_write'), false);
    assert.equal(can(actorPrefNoFlag, 'ai.direct_write'), false);
    assert.equal(can(actorPrefFlag, 'ai.direct_write'), true);
    assert.equal(can(actorAgentApplyPrefOff, 'ai.direct_write'), false);

    // Session actors need both preference and credential ceiling; desktop is not hard-enabled.
    assert.equal(
      can(
        actorFromUser(memberPref, { authType: 'session', allowDirectWrite: true }),
        'ai.direct_write'
      ),
      true
    );
    assert.equal(
      can(
        actorFromUser(memberPref, { authType: 'session', allowDirectWrite: false }),
        'ai.direct_write'
      ),
      false
    );
    assert.equal(
      can(
        actorFromUser(memberNoPref, { authType: 'session', allowDirectWrite: true }),
        'ai.direct_write'
      ),
      false
    );
    assert.equal(
      can(
        actorFromUser(sa, { authType: 'standalone', allowDirectWrite: false }),
        'ai.direct_write'
      ),
      false
    );

    const { app } = createApiApp({ db });
    const deniedWrite = await postAction(app, tokPrefNoFlag.plainToken, 'task.create', {
      title: '网页偏好不能提升令牌',
    });
    assert.equal(deniedWrite.status, 403);
    assert.equal(deniedWrite.body.code, 'direct_write_disabled');
    const allowedWrite = await postAction(app, tokFlagOnly.plainToken, 'task.create', {
      title: '令牌自身允许直写',
    });
    assert.equal(allowedWrite.status, 200);
    // /api/agent/status reports B1 CLI direct-write (credential flag × admin limit × writable
    // token scope), not the chat account preference: flag-only full token writes above, so
    // its CLI status must be true even though chat direct-write preference is off.
    const prefOffStatus = await getJson(app, '/api/agent/status', tokFlagOnly.plainToken);
    assert.equal(prefOffStatus.status, 200);
    assert.equal(prefOffStatus.body.directWriteEnabled, true);
    const prefOnStatus = await getJson(app, '/api/agent/status', tokPrefFlag.plainToken);
    assert.equal(prefOnStatus.status, 200);
    assert.equal(prefOnStatus.body.directWriteEnabled, true);
    const noFlagStatus = await getJson(app, '/api/agent/status', tokPrefNoFlag.plainToken);
    assert.equal(noFlagStatus.status, 200);
    assert.equal(noFlagStatus.body.directWriteEnabled, false);
    const agentApplyStatus = await getJson(app, '/api/agent/status', tokAgentApplyPrefOff.plainToken);
    assert.equal(agentApplyStatus.status, 200);
    assert.equal(agentApplyStatus.body.directWriteEnabled, true);
    const agentReadStatus = await getJson(app, '/api/agent/status', tokAgentReadFlag.plainToken);
    assert.equal(agentReadStatus.status, 200);
    assert.equal(agentReadStatus.body.directWriteEnabled, false);

    // sync-ical requires event.create AND credential direct-write (B1 gate, independent of chat pref).
    const agentReadSync = await app.request('http://127.0.0.1/api/workspace/sync-ical', {
      method: 'POST',
      headers: jsonHeaders(tokAgentRead.plainToken),
      body: JSON.stringify({ icalText: 'BEGIN:VCALENDAR\nEND:VCALENDAR' }),
    });
    assert.equal(agentReadSync.status, 403);
    const noFlagSync = await app.request('http://127.0.0.1/api/workspace/sync-ical', {
      method: 'POST',
      headers: jsonHeaders(tokSaNoFlag.plainToken),
      body: JSON.stringify({ icalText: 'BEGIN:VCALENDAR\nEND:VCALENDAR' }),
    });
    assert.equal(noFlagSync.status, 403);
    assert.equal(((await noFlagSync.json()) as { code: string }).code, 'direct_write_disabled');
    const missingLegacySync = await app.request('http://127.0.0.1/api/workspace/sync-ical', {
      method: 'POST',
      headers: jsonHeaders(tokSaFlag.plainToken),
      body: JSON.stringify({ icalText: 'BEGIN:VCALENDAR\nEND:VCALENDAR' }),
    });
    assert.equal(missingLegacySync.status, 503);
    const missingLegacyBody = (await missingLegacySync.json()) as {
      ok: boolean;
      code: string;
      error: string;
    };
    assert.equal(missingLegacyBody.ok, false);
    assert.equal(missingLegacyBody.code, 'legacy_unavailable');
    assert.equal(missingLegacyBody.error.includes('legacy-adapters'), false);
    assert.equal(missingLegacyBody.error.includes('connectors.mjs'), false);
    // agent:apply with event.create + token direct-write flag passes B1 even when the
    // account's AI chat preference is off; it reaches the legacy adapter (503 here).
    const agentApplySync = await app.request('http://127.0.0.1/api/workspace/sync-ical', {
      method: 'POST',
      headers: jsonHeaders(tokAgentApplyPrefOff.plainToken),
      body: JSON.stringify({ icalText: 'BEGIN:VCALENDAR\nEND:VCALENDAR' }),
    });
    assert.equal(agentApplySync.status, 503);
    assert.equal(
      ((await agentApplySync.json()) as { code: string }).code,
      'legacy_unavailable'
    );

    // Legacy resolution only accepts explicit dir / env dir / bundled dir; no fallback.
    const tmpLegacyDir = makeTempDir('wb-access-legacy-');
    const prevEnvDir = process.env.WB_LEGACY_APP_DIR;
    try {
      assert.equal(
        resolveLegacyModulePath('connectors.mjs', tmpLegacyDir),
        join(tmpLegacyDir, 'connectors.mjs')
      );
      process.env.WB_LEGACY_APP_DIR = tmpLegacyDir;
      assert.equal(
        resolveLegacyModulePath('connectors.mjs'),
        join(tmpLegacyDir, 'connectors.mjs')
      );
      assert.equal(
        resolveLegacyModulePath('connectors.mjs', join(tmpLegacyDir, 'explicit')),
        join(tmpLegacyDir, 'explicit', 'connectors.mjs')
      );
      delete process.env.WB_LEGACY_APP_DIR;
      assert.ok(
        resolveLegacyModulePath('connectors.mjs').endsWith(join('legacy-adapters', 'legacy', 'connectors.mjs'))
      );
      await assert.rejects(
        () => loadLegacyModule('missing-connector.mjs', tmpLegacyDir),
        (err: unknown) =>
          err instanceof DomainError &&
          err.status === 503 &&
          err.code === 'legacy_unavailable' &&
          err.message === '旧版适配器未安装'
      );
      const siyuanUnconfigured = await runSiyuanSyncTick({
        db,
        sseHub: new SseHub(),
        ownerUserId: sa.id,
        legacyAppDir: FIXTURE_DIR,
        env: { SIYUAN_TOKEN: 'synthetic-siyuan-token' },
      });
      assert.deepEqual(siyuanUnconfigured, { executed: false, skippedReason: 'not_configured' });
      const siyuanMissingLegacy = await runSiyuanSyncTick({
        db,
        sseHub: new SseHub(),
        ownerUserId: sa.id,
        legacyAppDir: join(tmpLegacyDir, 'absent'),
        env: { SIYUAN_TOKEN: 'synthetic-siyuan-token' },
      });
      assert.deepEqual(siyuanMissingLegacy, {
        executed: false,
        skippedReason: 'legacy_unavailable',
      });
    } finally {
      if (prevEnvDir === undefined) delete process.env.WB_LEGACY_APP_DIR;
      else process.env.WB_LEGACY_APP_DIR = prevEnvDir;
      rmSync(tmpLegacyDir, { recursive: true, force: true });
    }
  } finally {
    db.close();
  }
});

test('Access boundaries: outbound URL rules, address-change secret re-entry, redirect rejection and sanitization', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'access-outbound-user',
    password: 'synthetic-pass-outbound',
    role: 'super_admin',
  });
  const token = createUserApiToken(db, {
    userId: user.id,
    name: 'outbound-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const gatewaySecret = 'synthetic-gateway-token-53ac';
  const gatewaySecret2 = 'synthetic-gateway-token-9d27';
  const voiceSecret = 'synthetic-stt-key-61be';
  const voiceSecret2 = 'synthetic-stt-key-2f48';

  // Pure URL validation matrix (fail-closed allowlist).
  const gatewayPolicy = { allowedHosts: ['gateway.example.test'] };
  assert.equal(validateOutboundUrl('https://gateway.example.test/v1').ok, false);
  assert.equal(
    validateOutboundUrl('https://gateway.example.test/v1', { allowedHosts: [] }).ok,
    false
  );
  assert.equal(validateOutboundUrl('https://gateway.example.test/v1', gatewayPolicy).ok, true);
  assert.equal(validateOutboundUrl('http://gateway.example.test/v1', gatewayPolicy).ok, false);
  assert.equal(validateOutboundUrl('http://127.0.0.1:9000/v1').ok, false);
  // allowLoopbackHttp never bypasses the deployment target allowlist.
  assert.equal(
    validateOutboundUrl('http://127.0.0.1:9000/v1', { allowLoopbackHttp: true }).ok,
    false
  );
  assert.equal(
    validateOutboundUrl('http://127.0.0.1:9000/v1', { allowedHosts: ['127.0.0.1:9000'] }).ok,
    false
  );
  assert.equal(
    validateOutboundUrl('http://127.0.0.1:9000/v1', {
      allowLoopbackHttp: true,
      allowedHosts: ['127.0.0.1:9000'],
    }).ok,
    true
  );
  assert.equal(
    validateOutboundUrl('https://127.0.0.1:9000/v1', { allowedHosts: ['127.0.0.1:9000'] }).ok,
    true
  );
  assert.equal(
    validateOutboundUrl('http://localhost:9000/v1', {
      allowLoopbackHttp: true,
      allowedHosts: ['localhost'],
    }).ok,
    true
  );
  assert.equal(
    validateOutboundUrl('https://user:pass@gateway.example.test/v1', gatewayPolicy).ok,
    false
  );
  assert.equal(validateOutboundUrl('https://gateway.example.test/v1#frag', gatewayPolicy).ok, false);
  assert.equal(
    validateOutboundUrl('https://gateway.example.test/v1?key=secret', gatewayPolicy).ok,
    false
  );
  // Private/link-local/CGNAT negatives are explicitly allowlisted first so the rejection
  // must come from the private/reserved classification, not from an empty allowlist.
  const privateOrReservedAddresses = [
    '10.0.1.10',
    '10.0.0.8',
    '169.254.169.254',
    '172.16.0.5',
    '172.16.0.6',
    '100.100.1.7',
  ];
  for (const address of privateOrReservedAddresses) {
    const checked = validateOutboundUrl(`https://${address}/v1`, {
      allowedHosts: [address],
    });
    assert.equal(
      checked.ok,
      false,
      `${address} must be rejected by private/CGNAT classification even when allowlisted`
    );
    assert.match(checked.ok ? '' : checked.reason, /内网|链路本地/);
  }
  const rfc5737Address = '198.51.100.7';
  assert.equal(validateOutboundUrl(`https://${rfc5737Address}/v1`).ok, false);
  assert.equal(validateOutboundUrl('https://198.51.100.8/v1').ok, false);
  assert.equal(
    validateOutboundUrl(`https://${rfc5737Address}/v1`, {
      allowedHosts: [rfc5737Address],
    }).ok,
    true
  );
  assert.equal(
    validateOutboundUrl('https://gateway.example.test/v1', {
      allowedHosts: ['other.example.test'],
    }).ok,
    false
  );
  assert.equal(
    validateOutboundUrl('https://gateway.example.test:8443/v1', {
      allowedHosts: ['gateway.example.test:8443'],
    }).ok,
    true
  );
  assert.equal(
    await validateOutboundUrlResolved('https://10.0.0.9/v1').then((r) => r.ok),
    false
  );
  // DNS failure, empty answer, timeout, and private resolution all fail closed.
  assert.equal(
    await validateOutboundUrlResolved(
      'https://gateway.example.test/v1',
      gatewayPolicy,
      { lookupFn: async () => { throw new Error('synthetic dns failure'); } }
    ).then((r) => r.ok),
    false
  );
  assert.equal(
    await validateOutboundUrlResolved(
      'https://gateway.example.test/v1',
      gatewayPolicy,
      { lookupFn: async () => [] }
    ).then((r) => r.ok),
    false
  );
  assert.equal(
    await validateOutboundUrlResolved(
      'https://gateway.example.test/v1',
      gatewayPolicy,
      { lookupFn: () => new Promise(() => {}), lookupTimeoutMs: 20 }
    ).then((r) => r.ok),
    false
  );
  assert.equal(
    await validateOutboundUrlResolved(
      'https://gateway.example.test/v1',
      gatewayPolicy,
      { lookupFn: async () => [{ address: '10.0.0.9', family: 4 }] }
    ).then((r) => r.ok),
    false
  );
  const resolvedOk = await validateOutboundUrlResolved(
    'https://gateway.example.test/v1',
    gatewayPolicy,
    { lookupFn: async () => [{ address: '203.0.113.10', family: 4 }] }
  );
  assert.equal(resolvedOk.ok, true);
  assert.deepEqual(resolvedOk.ok ? resolvedOk.resolvedAddresses : [], ['203.0.113.10']);
  const loopbackPolicy = { allowLoopbackHttp: true, allowedHosts: ['localhost'] };
  // localhost must resolve exclusively to loopback addresses; any public/private drift is rejected.
  assert.equal(
    await validateOutboundUrlResolved('http://localhost:9000/v1', loopbackPolicy, {
      lookupFn: async () => [{ address: '203.0.113.10', family: 4 }],
    }).then((r) => r.ok),
    false
  );
  assert.equal(
    await validateOutboundUrlResolved('http://localhost:9000/v1', loopbackPolicy, {
      lookupFn: async () => [
        { address: '127.0.0.1', family: 4 },
        { address: '203.0.113.10', family: 4 },
      ],
    }).then((r) => r.ok),
    false
  );
  const loopbackResolved = await validateOutboundUrlResolved(
    'http://localhost:9000/v1',
    loopbackPolicy,
    {
      lookupFn: async () => [
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ],
    }
  );
  assert.equal(loopbackResolved.ok, true);
  assert.deepEqual(loopbackResolved.ok ? loopbackResolved.resolvedAddresses : [], [
    '127.0.0.1',
    '::1',
  ]);
  // Cloud loopback switch alone must not bypass the allowlist.
  assert.equal(
    validateOutboundUrl('http://127.0.0.1:9000/v1', {
      allowLoopbackHttp: true,
      allowedHosts: [],
    }).ok,
    false
  );

  // Deployment policy defaults: cloud local bridge stays disabled unless explicitly configured.
  assert.deepEqual(
    resolveDefaultLocalAgentDeploymentPolicy({
      standaloneDesktop: true,
      bindHost: '127.0.0.1',
      env: {},
    }).mode,
    'standalone'
  );
  assert.equal(
    resolveDefaultLocalAgentDeploymentPolicy({
      standaloneDesktop: true,
      bindHost: '0.0.0.0',
      env: {},
    }).mode,
    'disabled'
  );
  const cloudFixed = resolveDefaultLocalAgentDeploymentPolicy({
    standaloneDesktop: false,
    bindHost: '0.0.0.0',
    env: {
      WB_LOCAL_AGENT_OWNER_USER_ID: user.id,
      WB_LOCAL_AGENT_ENDPOINT: 'https://gateway.example.test/v1',
    },
  });
  assert.equal(cloudFixed.mode, 'cloud-fixed');
  assert.equal(cloudFixed.allowCli, false);
  assert.equal(cloudFixed.allowLoopbackHttp, false);

  const desktopSecret = '{{SECRET_mx3l6v8q}}';
  const desktopHeaders = {
    'content-type': 'application/json',
    'x-workbench-standalone': desktopSecret,
  };
  const postDesktopAction = async (name: string, payload: Record<string, unknown>) => {
    const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
      method: 'POST',
      headers: desktopHeaders,
      body: JSON.stringify({ via: 'web', payload }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const { app, actionEngine } = createApiApp({
    db,
    standaloneDesktop: true,
    bindHost: '127.0.0.1',
    standaloneHandshakeSecret: desktopSecret,
    localAgentDeployment: { mode: 'standalone', allowLoopbackHttp: true, allowCli: true },
  });
  try {
    // Standalone local bridge requires real desktop-auth context; full API token is rejected.
    const tokenDenied = await postAction(app, token.plainToken, 'user.settings.update', {
      key: 'local_agent_config',
      value: {
        mode: 'openai_compat',
        endpoint: 'http://127.0.0.1:12345/v1',
        localToken: gatewaySecret,
      },
    });
    assert.equal(tokenDenied.status, 403);
    const tokenDraftDenied = await app.request(
      'http://127.0.0.1/api/settings/local-agent/test',
      {
        method: 'POST',
        headers: jsonHeaders(token.plainToken),
        body: JSON.stringify({
          mode: 'openai_compat',
          endpoint: 'http://127.0.0.1:12345/v1',
        }),
      }
    );
    assert.equal(tokenDraftDenied.status, 403);
    // Production default CLI execution is off; only injected trusted test execution may run.
    const cliDenied = await postDesktopAction('user.settings.update', {
      key: 'local_agent_config',
      value: { mode: 'cli_codex', cliBin: 'codex' },
    });
    assert.equal(cliDenied.status, 403);

    for (const endpoint of [
      'http://gateway.example.test/v1',
      'https://user:pass@gateway.example.test/v1',
      'https://gateway.example.test/v1#frag',
      'https://gateway.example.test/v1?key=secret',
      'https://10.0.1.20/v1',
    ]) {
      const res = await postDesktopAction('user.settings.update', {
        key: 'local_agent_config',
        value: { mode: 'openai_compat', endpoint, localToken: gatewaySecret },
      });
      assert.equal(res.status, 400, `gateway endpoint must be rejected: ${endpoint}`);
    }

    const saved = await postDesktopAction('user.settings.update', {
      key: 'local_agent_config',
      value: {
        mode: 'openai_compat',
        endpoint: 'http://127.0.0.1:12345/v1',
        model: 'local-model',
        localToken: gatewaySecret,
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(JSON.stringify(saved.body).includes(gatewaySecret), false);
    assert.equal(readLocalAgentConfig(db, user.id).localToken, gatewaySecret);

    const changedWithoutSecret = await postDesktopAction('user.settings.update', {
      key: 'local_agent_config',
      value: { mode: 'openai_compat', endpoint: 'http://127.0.0.1:12346/v1' },
    });
    assert.equal(changedWithoutSecret.status, 400);
    assert.match(String(changedWithoutSecret.body.error), /网关地址已变更，请重新填写本地网关令牌/);

    const draftChanged = await app.request('http://127.0.0.1/api/settings/local-agent/test', {
      method: 'POST',
      headers: desktopHeaders,
      body: JSON.stringify({
        mode: 'openai_compat',
        endpoint: 'http://127.0.0.1:12346/v1',
      }),
    });
    assert.equal(draftChanged.status, 400);
    const draftChangedBody = (await draftChanged.json()) as { error: string };
    assert.match(draftChangedBody.error, /网关地址已变更，请重新填写本地网关令牌/);

    // Redirecting gateway must be rejected without leaking URL or token.
    let redirectHits = 0;
    const redirectServer = createHttpServer((_req, res) => {
      redirectHits += 1;
      res.writeHead(302, { location: 'https://gateway.example.test/redirected' });
      res.end();
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', () => resolve()));
    const redirectPort = (redirectServer.address() as AddressInfo).port;
    try {
      const savedRedirect = await postDesktopAction('user.settings.update', {
        key: 'local_agent_config',
        value: {
          mode: 'openai_compat',
          endpoint: `http://127.0.0.1:${redirectPort}/v1`,
          model: 'local-model',
          localToken: gatewaySecret2,
        },
      });
      assert.equal(savedRedirect.status, 200);
      assert.equal(JSON.stringify(savedRedirect.body).includes(gatewaySecret2), false);
      const testRes = await app.request('http://127.0.0.1/api/settings/local-agent/test', {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(testRes.status, 502);
      const testText = await testRes.text();
      assert.ok(redirectHits >= 1);
      assert.equal(testText.includes(gatewaySecret2), false);
      assert.equal(testText.includes('127.0.0.1'), false);
      assert.equal(testText.includes('gateway.example.test'), false);
      assert.equal(testText.includes('redirected'), false);
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
    }

    // STT URL/secret rules mirror the gateway rules.
    for (const baseUrl of [
      'http://stt.example.test/v1',
      'https://user:pass@stt.example.test/v1',
      'https://stt.example.test/v1#frag',
      'https://stt.example.test/v1?key=secret',
      'https://10.0.0.9/v1',
    ]) {
      const res = await app.request('http://127.0.0.1/api/voice/settings', {
        method: 'PUT',
        headers: jsonHeaders(token.plainToken),
        body: JSON.stringify({ enabled: true, baseUrl, apiKey: voiceSecret }),
      });
      assert.equal(res.status, 400, `STT URL must be rejected: ${baseUrl}`);
    }
    const voiceSaved = await app.request('http://127.0.0.1/api/voice/settings', {
      method: 'PUT',
      headers: jsonHeaders(token.plainToken),
      body: JSON.stringify({
        enabled: true,
        baseUrl: 'http://127.0.0.1:12347/v1',
        apiKey: voiceSecret,
        model: 'whisper-1',
      }),
    });
    assert.equal(voiceSaved.status, 200);
    const voiceSavedText = await voiceSaved.text();
    assert.equal(voiceSavedText.includes(voiceSecret), false);
    assert.equal((JSON.parse(voiceSavedText) as { voice: { hasApiKey: boolean } }).voice.hasApiKey, true);

    const voiceChanged = await app.request('http://127.0.0.1/api/voice/settings', {
      method: 'PUT',
      headers: jsonHeaders(token.plainToken),
      body: JSON.stringify({ enabled: true, baseUrl: 'http://127.0.0.1:12348/v1' }),
    });
    assert.equal(voiceChanged.status, 400);
    assert.match(
      String(((await voiceChanged.json()) as { error: string }).error),
      /STT 地址已变更，请重新填写 API 密钥/
    );
    const voiceDraftChanged = await app.request('http://127.0.0.1/api/voice/test', {
      method: 'POST',
      headers: jsonHeaders(token.plainToken),
      body: JSON.stringify({ baseUrl: 'http://127.0.0.1:12348/v1' }),
    });
    assert.equal(voiceDraftChanged.status, 400);
    assert.match(
      String(((await voiceDraftChanged.json()) as { message: string }).message),
      /STT 地址已变更，请重新填写 API 密钥/
    );
    const voiceChangedWithKey = await app.request('http://127.0.0.1/api/voice/settings', {
      method: 'PUT',
      headers: jsonHeaders(token.plainToken),
      body: JSON.stringify({
        enabled: true,
        baseUrl: 'http://127.0.0.1:12348/v1',
        apiKey: voiceSecret2,
      }),
    });
    assert.equal(voiceChangedWithKey.status, 200);
    assert.equal((await voiceChangedWithKey.text()).includes(voiceSecret2), false);

    // Redirecting STT endpoint returns sanitized network error.
    const sttRedirect = createHttpServer((_req, res) => {
      res.writeHead(302, { location: 'https://stt.example.test/redirected' });
      res.end();
    });
    await new Promise<void>((resolve) => sttRedirect.listen(0, '127.0.0.1', () => resolve()));
    const sttPort = (sttRedirect.address() as AddressInfo).port;
    try {
      const saveSttRedirect = await app.request('http://127.0.0.1/api/voice/settings', {
        method: 'PUT',
        headers: jsonHeaders(token.plainToken),
        body: JSON.stringify({
          enabled: true,
          baseUrl: `http://127.0.0.1:${sttPort}/v1`,
          apiKey: voiceSecret2,
        }),
      });
      assert.equal(saveSttRedirect.status, 200);
      const sttTest = await app.request('http://127.0.0.1/api/voice/test', {
        method: 'POST',
        headers: jsonHeaders(token.plainToken),
        body: JSON.stringify({}),
      });
      assert.equal(sttTest.status, 200);
      const sttTestBody = (await sttTest.json()) as {
        ok: boolean;
        code: string;
        message: string;
      };
      assert.equal(sttTestBody.ok, false);
      assert.equal(sttTestBody.code, 'network_error');
      assert.equal(sttTestBody.message.includes(voiceSecret2), false);
      assert.equal(sttTestBody.message.includes('127.0.0.1'), false);
      assert.equal(sttTestBody.message.includes('stt.example.test'), false);
    } finally {
      await new Promise<void>((resolve) => sttRedirect.close(() => resolve()));
    }

    // Shared sanitizers remove paths, URLs and bearer/token-like secrets.
    const dirty = `failed Bearer synthetic-bearer-77 at https://gateway.example.test/v1?key=${gatewaySecret} path /opt/example/private/config.json wba_synthetic_1234567890`;
    const cleanUpstream = sanitizeUpstreamErrorText(dirty);
    assert.equal(cleanUpstream.includes('synthetic-bearer-77'), false);
    assert.equal(cleanUpstream.includes('gateway.example.test'), false);
    assert.equal(cleanUpstream.includes('/opt/example'), false);
    assert.equal(cleanUpstream.includes('wba_synthetic_1234567890'), false);
    const cleanVoice = sanitizeVoiceError(dirty, [gatewaySecret, voiceSecret]);
    assert.equal(cleanVoice.includes(gatewaySecret), false);
    assert.equal(cleanVoice.includes('synthetic-bearer-77'), false);
    assert.equal(cleanVoice.includes('gateway.example.test'), false);
    assert.equal(cleanVoice.includes('/opt/example'), false);

    // ensure engine is wired with the same local bridge policy
    assert.equal(typeof actionEngine.execute, 'function');
  } finally {
    db.close();
  }
});

test('Access boundaries: dual-admin policy ceilings and no plaintext API tokens in SQLite or logs', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const userA = createUser(db, {
    username: 'access-admin-a',
    password: 'synthetic-pass-admin-a',
    role: 'super_admin',
  });
  const userB = createUser(db, {
    username: 'access-admin-b',
    password: 'synthetic-pass-admin-b',
    role: 'super_admin',
  });
  const admin = createUser(db, {
    username: 'access-limited-admin',
    password: 'synthetic-pass-limited-admin',
    role: 'admin',
  });
  const { actionEngine } = createApiApp({ db, edition: 'enterprise' });
  try {
    const actorA = actorFromUser(userA, { allowDirectWrite: true });
    const actorB = actorFromUser(userB, { allowDirectWrite: true });
    const adminActor = actorFromUser(admin, { allowDirectWrite: true });

    // Super admin sets policy ceiling on the second super admin.
    const setPolicy = actionEngine.execute({
      actionName: 'admin.user.set_policy',
      actor: actorA,
      via: 'web',
      payload: {
        userId: userB.id,
        aiPolicy: { dailyLimit: 7, allowedModels: ['acme/only-model'], directWrite: true },
      },
    });
    const bAfterSet = setPolicy.data.user as User;
    assert.equal(bAfterSet.aiPolicy.dailyLimit, 7);
    assert.deepEqual(bAfterSet.aiPolicy.allowedModels, ['acme/only-model']);

    // Self-service cannot elevate quota/model allowlist above admin policy.
    const selfUpdate = actionEngine.execute({
      actionName: 'user.policy.update_self',
      actor: actorB,
      via: 'web',
      payload: {
        aiPolicy: {
          dailyLimit: 0,
          allowedModels: [],
          directWrite: false,
          hostMemory: false,
          hostDocs: false,
        },
      },
    });
    const bAfterSelf = selfUpdate.data.user as User;
    assert.equal(bAfterSelf.aiPolicy.dailyLimit, 7);
    assert.deepEqual(bAfterSelf.aiPolicy.allowedModels, ['acme/only-model']);
    assert.equal(bAfterSelf.aiPolicy.directWrite, false);

    // Admin role cannot manage a super_admin target.
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'admin.user.set_policy',
          actor: adminActor,
          via: 'web',
          payload: { userId: userA.id, aiPolicy: { dailyLimit: 1 } },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );

    // Two super admins: can disable one, but last active super admin is protected.
    actionEngine.execute({
      actionName: 'admin.user.toggle_status',
      actor: actorA,
      via: 'web',
      payload: { userId: userB.id, status: 'disabled' },
    });
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'admin.user.toggle_status',
          actor: actorA,
          via: 'web',
          payload: { userId: userA.id, status: 'disabled' },
        }),
      (err: unknown) =>
        err instanceof DomainError && err.code === 'last_super_admin_protected'
    );

    // Token issuance never persists plaintext in SQLite or logs, and idempotency is rejected.
    const issued = actionEngine.execute({
      actionName: 'user.token.create',
      actor: actorA,
      via: 'web',
      payload: { name: 'issued-once', scopes: ['full'], allowDirectWrite: false },
    });
    const plainToken = (issued.data.token as { plainToken: string }).plainToken;
    assert.ok(plainToken.startsWith('wba_'));
    const logged: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => logged.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
    try {
      assert.throws(
        () =>
          actionEngine.execute({
            actionName: 'user.token.create',
            actor: actorA,
            via: 'web',
            idempotencyKey: 'idem-token-issued-once',
            payload: { name: 'issued-again', scopes: ['full'], allowDirectWrite: false },
          }),
        (err: unknown) => err instanceof DomainError && err.status === 400
      );
      const tokenRows = db
        .prepare('SELECT idempotency_key, action_name FROM idempotency_keys')
        .all() as Array<{ idempotency_key: string; action_name: string }>;
      assert.equal(
        tokenRows.some((r) => r.action_name === 'user.token.create'),
        false
      );
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
    assert.equal(logged.some((l) => l.includes(plainToken)), false);

    // Scan every table's JSON rows for the issued plaintext token.
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((r) => r.name);
    for (const table of tables) {
      const rows = db.prepare(`SELECT * FROM "${table}"`).all();
      const dump = JSON.stringify(rows);
      assert.equal(
        dump.includes(plainToken),
        false,
        `plaintext API token must not be persisted in table ${table}`
      );
    }
    const tokenRow = db
      .prepare("SELECT token_hash FROM api_tokens WHERE name = 'issued-once'")
      .get() as { token_hash: string } | undefined;
    assert.ok(tokenRow);
    assert.notEqual(tokenRow.token_hash, plainToken);

    // Sanity: mapUserRow retains admin-set ceiling after reload.
    const reloaded = mapUserRow(
      db.prepare('SELECT * FROM users WHERE id = ?').get(userB.id) as unknown as Parameters<
        typeof mapUserRow
      >[0]
    );
    assert.equal(reloaded.aiPolicy.dailyLimit, 7);
    assert.deepEqual(reloaded.aiPolicy.allowedModels, ['acme/only-model']);
  } finally {
    db.close();
  }
});


test('Access boundaries: admin limits decouple self preferences and cap existing/new tokens', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const adminA = createUser(db, {
      username: 'limits-admin-a',
      password: '{{SECRET_ab12cd34}}',
      role: 'super_admin',
    });
    const userB = createUser(db, {
      username: 'limits-admin-b',
      password: '{{SECRET_ab12cd35}}',
      role: 'super_admin',
    });
    const existingTok = createUserApiToken(db, {
      userId: userB.id,
      name: 'limits-existing',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const { actionEngine } = createApiApp({ db, edition: 'enterprise' });
    const actorA = actorFromUser(adminA, { allowDirectWrite: true });

    const before = resolveBearerTokenActor(db, existingTok.plainToken);
    assert.ok(before);
    assert.equal(can(before, 'ai.chat'), true);
    // Account preference is still off by default; full token flag alone cannot enable chat direct write.
    assert.equal(can(before, 'ai.direct_write'), false);

    const setPolicy = actionEngine.execute({
      actionName: 'admin.user.set_policy',
      actor: actorA,
      via: 'web',
      payload: { userId: userB.id, aiPolicy: { chat: false, directWrite: false } },
    });
    const afterSet = setPolicy.data.user as User;
    assert.equal(afterSet.aiPolicy.chat, false);
    assert.equal(afterSet.aiPolicy.directWrite, false);
    assert.equal(afterSet.aiLimits?.chat, false);
    assert.equal(afterSet.aiLimits?.directWrite, false);

    // Self-service can update its own preference but can never re-open admin-closed limits.
    const actorB = actorFromUser(userB);
    const self = actionEngine.execute({
      actionName: 'user.policy.update_self',
      actor: actorB,
      via: 'web',
      payload: { aiPolicy: { chat: true, directWrite: true } },
    });
    const selfUser = self.data.user as User;
    assert.equal(selfUser.aiPolicy.chat, false);
    assert.equal(selfUser.aiPolicy.directWrite, false);
    assert.equal(selfUser.aiLimits?.chat, false);
    assert.equal(selfUser.aiLimits?.directWrite, false);
    const rawB = JSON.parse(
      (db.prepare('SELECT ai_policy_json FROM users WHERE id = ?').get(userB.id) as {
        ai_policy_json: string;
      }).ai_policy_json
    ) as { chat: boolean; directWrite: boolean; limits: { chat: boolean; directWrite: boolean } };
    assert.equal(rawB.chat, true);
    assert.equal(rawB.directWrite, true);
    assert.equal(rawB.limits.chat, false);
    assert.equal(rawB.limits.directWrite, false);

    // Self and admin schemas reject attempts to write the admin-only limits object.
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'user.policy.update_self',
          actor: actorB,
          via: 'web',
          payload: { aiPolicy: { chat: true, limits: { chat: true } } },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 400
    );
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'admin.user.set_policy',
          actor: actorA,
          via: 'web',
          payload: { userId: userB.id, aiPolicy: { limits: { chat: false } } },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 400
    );

    // Existing and newly issued tokens cannot exceed admin limits.
    const existingAfter = resolveBearerTokenActor(db, existingTok.plainToken);
    assert.ok(existingAfter);
    assert.equal(can(existingAfter, 'ai.chat'), false);
    assert.equal(can(existingAfter, 'ai.direct_write'), false);
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'task.create',
          actor: existingAfter,
          payload: { title: 'blocked existing token' },
        }),
      (err: unknown) =>
        err instanceof DomainError && err.status === 403 && err.code === 'direct_write_disabled'
    );
    const newTok = createUserApiToken(db, {
      userId: userB.id,
      name: 'limits-new',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const newActor = resolveBearerTokenActor(db, newTok.plainToken);
    assert.ok(newActor);
    assert.equal(can(newActor, 'ai.chat'), false);
    assert.equal(can(newActor, 'ai.direct_write'), false);
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'task.create',
          actor: newActor,
          payload: { title: 'blocked new token' },
        }),
      (err: unknown) =>
        err instanceof DomainError && err.status === 403 && err.code === 'direct_write_disabled'
    );

    // Admin explicitly raises the ceiling again; effective preference can then apply.
    actionEngine.execute({
      actionName: 'admin.user.set_policy',
      actor: actorA,
      via: 'web',
      payload: { userId: userB.id, aiPolicy: { chat: true, directWrite: true } },
    });
    const newActorAfter = resolveBearerTokenActor(db, newTok.plainToken);
    assert.ok(newActorAfter);
    assert.equal(can(newActorAfter, 'ai.chat'), true);
    assert.equal(can(newActorAfter, 'ai.direct_write'), true);
    const created = actionEngine.execute({
      actionName: 'task.create',
      actor: newActorAfter,
      payload: { title: 'allowed after admin re-enable' },
    });
    assert.equal(created.ok, true);
  } finally {
    db.close();
  }
});

test('Access boundaries: standalone local bridge requires desktop auth and trusted CLI execution', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const owner = createUser(db, {
      username: 'desktop-owner',
      password: '{{SECRET_cd12ef34}}',
      role: 'super_admin',
    });
    const standalonePolicy = resolveDefaultLocalAgentDeploymentPolicy({
      standaloneDesktop: true,
      bindHost: '127.0.0.1',
      env: {},
    });
    assert.equal(standalonePolicy.mode, 'standalone');
    assert.equal(standalonePolicy.allowCli, false);
    const bridge = new LocalAgentBridge(db, standalonePolicy);
    const plainActor = actorFromUser(owner, { authType: 'standalone' });
    const desktopActor = actorFromUser(owner, { authType: 'standalone', desktopAuth: true });
    const plainDecision = bridge.evaluateActor(plainActor);
    assert.equal(plainDecision.allowed, false);
    assert.equal(plainDecision.reason, 'desktop_auth_required');
    const desktopDecision = bridge.evaluateActor(desktopActor);
    assert.equal(desktopDecision.allowed, true);
    assert.equal(desktopDecision.allowCli, false);
    const userIdDecision = bridge.evaluateUserId(owner.id);
    assert.equal(userIdDecision.allowed, false);
    assert.equal(userIdDecision.reason, 'desktop_auth_required');
    const tokenActor = actorFromUser(owner, {
      authType: 'token',
      tokenScopes: ['full'],
      allowDirectWrite: true,
    });
    const tokenDecision = bridge.evaluateActor(tokenActor);
    assert.equal(tokenDecision.allowed, false);
    assert.equal(tokenDecision.reason, 'desktop_auth_required');

    const cliNoTrust = new LocalAgentBridge(db, { ...standalonePolicy, allowCli: true });
    assert.equal(cliNoTrust.evaluateActor(desktopActor).allowed, true);
    assert.equal(cliNoTrust.evaluateActor(desktopActor).allowCli, false);
    const cliTrusted = new LocalAgentBridge(db, {
      ...standalonePolicy,
      allowCli: true,
      testCliExecution: { command: process.execPath, args: ['-e', 'process.stdout.write("ok")'] },
    });
    assert.equal(cliTrusted.evaluateActor(desktopActor).allowed, true);
    assert.equal(cliTrusted.evaluateActor(desktopActor).allowCli, true);
    assert.equal(cliTrusted.evaluateActor(plainActor).allowed, false);

    // Production default standalone bridge approves/revokes specific drivers via approveCliDriver
    bridge.approveCliDriver({ driverId: 'cli_claude', executablePath: process.execPath, displayName: 'Safe Claude' });
    assert.equal(bridge.hasApprovedCli('cli_claude'), true);
    assert.equal(bridge.hasApprovedCli('cli_codex'), false);
    assert.equal(bridge.evaluateActor(desktopActor).allowCli, true);
    assert.equal(bridge.evaluateUserId(owner.id).allowed, false);
    bridge.clearApprovedCliDriver('cli_claude');
    assert.equal(bridge.hasApprovedCli('cli_claude'), false);

    // A normal password login cannot spoof desktopAuth via a crafted User-Agent.
    const spoofedLogin = authenticatePasswordLogin(
      db,
      'desktop-owner',
      '{{SECRET_cd12ef34}}',
      'standalone-desktop:spoofed'
    );
    const spoofedActor = resolveSessionActor(db, spoofedLogin.sessionId);
    assert.ok(spoofedActor);
    assert.equal(spoofedActor.actor.desktopAuth, false);
    assert.equal(bridge.evaluateActor(spoofedActor.actor).allowed, false);
  } finally {
    db.close();
  }
});

test('Access boundaries: invalid cloud-fixed endpoint disables bridge; switched fixed endpoint requires fresh secret', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const user = createUser(db, {
      username: 'fixed-owner',
      password: '{{SECRET_ef12gh34}}',
      role: 'super_admin',
    });
    const oldSecret = '{{SECRET_oldfixed}}';
    const newSecret = '{{SECRET_newfixed}}';
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'local_agent_config', ?, ?)`
    ).run(
      user.id,
      JSON.stringify({
        mode: 'openai_compat',
        name: 'old gateway',
        endpoint: 'https://old.example.test/v1',
        model: 'old-model',
        localToken: oldSecret,
        cliBin: '',
      }),
      ts
    );
    const tok = createUserApiToken(db, {
      userId: user.id,
      name: 'fixed-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const actor = actorFromUser(user, { allowDirectWrite: true });
    const invalidPolicy = {
      mode: 'cloud-fixed' as const,
      ownerUserId: user.id,
      fixedEndpoint: 'http://gateway.example.test/v1',
      allowedOutboundHosts: ['gateway.example.test'],
      allowLoopbackHttp: false,
    };
    const invalidBridge = new LocalAgentBridge(db, invalidPolicy);
    const invalidActorDecision = invalidBridge.evaluateActor(actor);
    assert.equal(invalidActorDecision.allowed, false);
    assert.equal(invalidActorDecision.reason, 'fixed_endpoint_invalid');
    assert.equal(invalidBridge.evaluateUserId(user.id).reason, 'fixed_endpoint_invalid');

    const invalidApp = createApiApp({ db, localAgentDeployment: invalidPolicy });
    const invalidTest = await invalidApp.app.request(
      'http://127.0.0.1/api/settings/local-agent/test',
      {
        method: 'POST',
        headers: jsonHeaders(tok.plainToken),
        body: JSON.stringify({}),
      }
    );
    assert.equal(invalidTest.status, 503);
    const invalidTestBody = (await invalidTest.json()) as { code: string };
    assert.equal(invalidTestBody.code, 'local_agent_fixed_endpoint_invalid');
    assert.throws(
      () =>
        invalidApp.actionEngine.execute({
          actionName: 'user.settings.update',
          actor,
          via: 'web',
          payload: { key: 'local_agent_config', value: { mode: 'openai_compat', model: 'x' } },
        }),
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === 'local_agent_fixed_endpoint_invalid'
    );

    const validPolicy = {
      mode: 'cloud-fixed' as const,
      ownerUserId: user.id,
      fixedEndpoint: 'https://new.example.test/v1',
      allowedOutboundHosts: ['old.example.test', 'new.example.test'],
      allowLoopbackHttp: false,
    };
    const validApp = createApiApp({ db, localAgentDeployment: validPolicy });
    // Partial save after fixed endpoint switch must not reuse old secret with new address.
    assert.throws(
      () =>
        validApp.actionEngine.execute({
          actionName: 'user.settings.update',
          actor,
          via: 'web',
          payload: {
            key: 'local_agent_config',
            value: { mode: 'openai_compat', model: 'new-model' },
          },
        }),
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 400 &&
        /网关地址已变更/.test(err.message)
    );
    const stillOld = readLocalAgentConfig(db, user.id);
    assert.equal(stillOld.endpoint, 'https://old.example.test/v1');
    assert.equal(stillOld.localToken, oldSecret);

    const saved = validApp.actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: {
        key: 'local_agent_config',
        value: { mode: 'openai_compat', model: 'new-model', localToken: newSecret },
      },
    });
    assert.equal(saved.ok, true);
    const updated = readLocalAgentConfig(db, user.id);
    assert.equal(updated.endpoint, 'https://new.example.test/v1');
    assert.equal(updated.localToken, newSecret);
    assert.equal(updated.model, 'new-model');
    assert.equal(JSON.stringify(saved.data).includes(newSecret), false);

    const draftMismatch = await validApp.app.request(
      'http://127.0.0.1/api/settings/local-agent/test',
      {
        method: 'POST',
        headers: jsonHeaders(tok.plainToken),
        body: JSON.stringify({
          mode: 'openai_compat',
          endpoint: 'https://old.example.test/v1',
          localToken: newSecret,
        }),
      }
    );
    assert.equal(draftMismatch.status, 403);
  } finally {
    db.close();
  }
});

test('Access boundaries: cloud-fixed first localToken-only save persists token and is used by subsequent calls', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  let gateway: ReturnType<typeof createHttpServer> | null = null;
  try {
    const user = createUser(db, {
      username: 'fixed-first-token',
      password: 'synthetic-fixed-first-pass',
      role: 'super_admin',
    });
    const firstSecret = 'fixed-first-gateway-secret';
    const secondSecret = `${firstSecret}-rotated`;
    let receivedAuth = '';
    let receivedPath = '';
    let gatewayHits = 0;
    const gatewayServer = createHttpServer((req, res) => {
      gatewayHits += 1;
      receivedAuth = String(req.headers.authorization ?? '');
      receivedPath = String(req.url ?? '');
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'gateway-ok' } }],
          })
        );
      });
    });
    gateway = gatewayServer;
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (gatewayServer.address() as AddressInfo).port;
    const fixedEndpoint = `http://127.0.0.1:${port}/v1`;
    const deployment = {
      mode: 'cloud-fixed' as const,
      ownerUserId: user.id,
      fixedEndpoint,
      allowLoopbackHttp: true,
      allowedOutboundHosts: ['127.0.0.1'],
    };
    const { app, actionEngine } = createApiApp({ db, localAgentDeployment: deployment });
    const actor = actorFromUser(user, { allowDirectWrite: true });

    // First save submits only localToken (no mode/endpoint): cloud-fixed must persist
    // openai_compat + fixed endpoint so the token is retained instead of cleared as disabled.
    const saved = actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: { localToken: firstSecret } },
    });
    assert.equal(saved.ok, true);
    assert.equal(JSON.stringify(saved.data).includes(firstSecret), false);
    const stored = readLocalAgentConfig(db, user.id);
    assert.equal(stored.mode, 'openai_compat');
    assert.equal(stored.endpoint, fixedEndpoint);
    assert.equal(stored.localToken, firstSecret);

    const bridge = new LocalAgentBridge(db, deployment);
    const effective = bridge.getConfigForActor(actor);
    assert.equal(effective.mode, 'openai_compat');
    assert.equal(effective.endpoint, fixedEndpoint);
    assert.equal(effective.localToken, firstSecret);
    assert.equal(bridge.isConfigured(actor), true);
    const reply = await bridge.ask({
      actor,
      messages: [{ role: 'user', content: 'ping' }],
    });
    assert.equal(reply, 'gateway-ok');
    assert.equal(receivedAuth, `Bearer ${firstSecret}`);
    assert.equal(receivedPath, '/v1');
    assert.equal(gatewayHits, 1);

    // Explicit disabled still clears the token/config as disabled.
    const disabled = actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: { mode: 'disabled' } },
    });
    assert.equal(disabled.ok, true);
    const afterDisable = readLocalAgentConfig(db, user.id);
    assert.equal(afterDisable.mode, 'disabled');
    assert.equal(afterDisable.localToken, '');

    // An explicitly stored disabled mode must stay disabled under cloud-fixed: the bridge
    // reports not configured, rejects ask with 503, and sends zero requests to the gateway.
    const disabledEffective = bridge.getConfigForActor(actor);
    assert.equal(disabledEffective.mode, 'disabled');
    assert.equal(disabledEffective.endpoint, '');
    assert.equal(disabledEffective.localToken, '');
    assert.equal(bridge.isConfigured(actor), false);
    await assert.rejects(
      () =>
        bridge.ask({
          actor,
          messages: [{ role: 'user', content: 'must-not-send' }],
        }),
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === 'local_agent_unavailable'
    );
    assert.equal(gatewayHits, 1);

    const chatTok = createUserApiToken(db, {
      userId: user.id,
      name: 'fixed-chat',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const disabledChat = await app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: jsonHeaders(chatTok.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: 'ping' }),
    });
    assert.equal(disabledChat.status, 503);
    const disabledChatBody = (await disabledChat.json()) as Record<string, unknown>;
    assert.equal(disabledChatBody.ok, false);
    assert.equal(disabledChatBody.code, 'channel_offline');
    assert.equal(gatewayHits, 1);

    // Re-enabling by submitting localToken alone switches back to openai_compat + fixed endpoint.
    const reenabled = actionEngine.execute({
      actionName: 'user.settings.update',
      actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: { localToken: secondSecret } },
    });
    assert.equal(reenabled.ok, true);
    assert.equal(JSON.stringify(reenabled.data).includes(secondSecret), false);
    const afterReenable = readLocalAgentConfig(db, user.id);
    assert.equal(afterReenable.mode, 'openai_compat');
    assert.equal(afterReenable.endpoint, fixedEndpoint);
    assert.equal(afterReenable.localToken, secondSecret);
    assert.equal(bridge.isConfigured(actor), true);
    const reenabledReply = await bridge.ask({
      actor,
      messages: [{ role: 'user', content: 'ping-again' }],
    });
    assert.equal(reenabledReply, 'gateway-ok');
    assert.equal(receivedAuth, `Bearer ${secondSecret}`);
    assert.equal(receivedPath, '/v1');
    assert.equal(gatewayHits, 2);
    const reenabledChat = await app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: jsonHeaders(chatTok.plainToken),
      body: JSON.stringify({ scopeId: 'global', message: 'ping-again' }),
    });
    assert.equal(reenabledChat.status, 200);
    const reenabledChatBody = (await reenabledChat.json()) as Record<string, unknown>;
    assert.equal(reenabledChatBody.ok, true);
    assert.equal(reenabledChatBody.reply, 'gateway-ok');
    assert.ok(gatewayHits > 2);
    assert.equal(receivedAuth, `Bearer ${secondSecret}`);
  } finally {
    const gatewayToClose = gateway;
    if (gatewayToClose) {
      await new Promise<void>((resolve) => gatewayToClose.close(() => resolve()));
    }
    db.close();
  }
});

test('Access boundaries: cloud-fixed no-arg bridge reads decision owner config for double admins', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  let gateway: ReturnType<typeof createHttpServer> | null = null;
  try {
    const earliestAdmin = createUser(db, {
      username: 'fixed-double-earliest',
      password: 'synthetic-fixed-first-pass',
      role: 'super_admin',
    });
    const owner = createUser(db, {
      username: 'fixed-double-owner',
      password: 'synthetic-fixed-first-pass',
      role: 'super_admin',
    });
    // Pin deterministic creation order so the earliest active super_admin is not the owner.
    db.prepare('UPDATE users SET created_at = ? WHERE id = ?').run(
      '2024-01-01T00:00:00.000Z',
      earliestAdmin.id
    );
    db.prepare('UPDATE users SET created_at = ? WHERE id = ?').run(
      '2024-01-02T00:00:00.000Z',
      owner.id
    );
    let gatewayHits = 0;
    let receivedAuth = '';
    const gatewayServer = createHttpServer((req, res) => {
      gatewayHits += 1;
      receivedAuth = String(req.headers.authorization ?? '');
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'gateway-ok' } }],
          })
        );
      });
    });
    gateway = gatewayServer;
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (gatewayServer.address() as AddressInfo).port;
    const fixedEndpoint = `http://127.0.0.1:${port}/v1`;
    const deployment = {
      mode: 'cloud-fixed' as const,
      ownerUserId: owner.id,
      fixedEndpoint,
      allowLoopbackHttp: true,
      allowedOutboundHosts: ['127.0.0.1'],
    };
    const { actionEngine } = createApiApp({ db, localAgentDeployment: deployment });
    const ownerActor = actorFromUser(owner, { allowDirectWrite: true });
    const earliestConfigCount = db
      .prepare(
        `SELECT COUNT(*) AS c FROM user_settings
         WHERE user_id = ? AND setting_key = 'local_agent_config'`
      )
      .get(earliestAdmin.id) as { c: number };
    assert.equal(Number(earliestConfigCount.c), 0);

    const firstSecret = 'fixed-first-gateway-secret';
    const saved = actionEngine.execute({
      actionName: 'user.settings.update',
      actor: ownerActor,
      via: 'web',
      payload: { key: 'local_agent_config', value: { localToken: firstSecret } },
    });
    assert.equal(saved.ok, true);
    const disabled = actionEngine.execute({
      actionName: 'user.settings.update',
      actor: ownerActor,
      via: 'web',
      payload: { key: 'local_agent_config', value: { mode: 'disabled' } },
    });
    assert.equal(disabled.ok, true);
    const ownerStored = readLocalAgentConfig(db, owner.id);
    assert.equal(ownerStored.mode, 'disabled');
    assert.equal(ownerStored.localToken, '');

    const bridge = new LocalAgentBridge(db, deployment);
    // No-arg reads must use decision.ownerUserId (the second admin), never fall back to the
    // earliest admin with no saved config.
    assert.equal(bridge.getConfig().mode, 'disabled');
    assert.equal(bridge.isConfigured(), false);
    await assert.rejects(
      () =>
        bridge.ask({
          messages: [{ role: 'user', content: 'must-not-send' }],
        }),
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === 'local_agent_unavailable'
    );
    assert.equal(gatewayHits, 0);

    const secondSecret = `${firstSecret}-owner`;
    const reenabled = actionEngine.execute({
      actionName: 'user.settings.update',
      actor: ownerActor,
      via: 'web',
      payload: { key: 'local_agent_config', value: { localToken: secondSecret } },
    });
    assert.equal(reenabled.ok, true);
    assert.equal(bridge.isConfigured(), true);
    const reply = await bridge.ask({
      messages: [{ role: 'user', content: 'ping-owner' }],
    });
    assert.equal(reply, 'gateway-ok');
    assert.equal(receivedAuth, `Bearer ${secondSecret}`);
    assert.equal(gatewayHits, 1);
  } finally {
    const gatewayToClose = gateway;
    if (gatewayToClose) {
      await new Promise<void>((resolve) => gatewayToClose.close(() => resolve()));
    }
    db.close();
  }
});

test('Access boundaries: cloud-fixed without explicit owner fails closed with zero gateway requests', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  let gateway: ReturnType<typeof createHttpServer> | null = null;
  try {
    const fallbackAdmin = createUser(db, {
      username: 'fixed-no-owner-admin',
      password: 'synthetic-fixed-first-pass',
      role: 'super_admin',
    });
    let gatewayHits = 0;
    const gatewayServer = createHttpServer((req, res) => {
      gatewayHits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'gateway-ok' } }],
          })
        );
      });
    });
    gateway = gatewayServer;
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (gatewayServer.address() as AddressInfo).port;
    const fixedEndpoint = `http://127.0.0.1:${port}/v1`;
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'local_agent_config', ?, ?)`
    ).run(
      fallbackAdmin.id,
      JSON.stringify({
        mode: 'openai_compat',
        name: 'fallback gateway',
        endpoint: fixedEndpoint,
        model: '',
        localToken: 'fixed-first-gateway-secret',
        cliBin: '',
      }),
      ts
    );
    const deployment = {
      mode: 'cloud-fixed' as const,
      fixedEndpoint,
      allowLoopbackHttp: true,
      allowedOutboundHosts: ['127.0.0.1'],
    };
    const bridge = new LocalAgentBridge(db, deployment);
    const actor = actorFromUser(fallbackAdmin, { allowDirectWrite: true });

    assert.equal(bridge.resolveOwnerUserId(), null);
    assert.equal(bridge.getConfig().mode, 'disabled');
    assert.equal(bridge.isConfigured(), false);
    assert.equal(bridge.isConfigured(fallbackAdmin.id), false);
    assert.equal(bridge.isConfigured(actor), false);
    await assert.rejects(
      () =>
        bridge.ask({
          messages: [{ role: 'user', content: 'must-not-send' }],
        }),
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === 'local_agent_unavailable'
    );
    await assert.rejects(
      () =>
        bridge.ask({
          actor,
          messages: [{ role: 'user', content: 'must-not-send-actor' }],
        }),
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === 'local_agent_unavailable'
    );
    assert.equal((await bridge.testConnection()).ok, false);
    assert.equal((await bridge.testConnection(undefined, undefined, actor)).ok, false);
    assert.equal(gatewayHits, 0);
  } finally {
    const gatewayToClose = gateway;
    if (gatewayToClose) {
      await new Promise<void>((resolve) => gatewayToClose.close(() => resolve()));
    }
    db.close();
  }
});

test('Access boundaries: cloud-fixed nonexistent or disabled owner fails closed with zero gateway requests', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  let gateway: ReturnType<typeof createHttpServer> | null = null;
  try {
    const activeAdmin = createUser(db, {
      username: 'fixed-invalid-admin',
      password: 'synthetic-fixed-first-pass',
      role: 'super_admin',
    });
    const disabledOwner = createUser(db, {
      username: 'fixed-disabled-owner',
      password: 'synthetic-fixed-first-pass',
      role: 'super_admin',
    });
    let gatewayHits = 0;
    const gatewayServer = createHttpServer((req, res) => {
      gatewayHits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'gateway-ok' } }],
          })
        );
      });
    });
    gateway = gatewayServer;
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (gatewayServer.address() as AddressInfo).port;
    const fixedEndpoint = `http://127.0.0.1:${port}/v1`;
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'local_agent_config', ?, ?)`
    ).run(
      disabledOwner.id,
      JSON.stringify({
        mode: 'openai_compat',
        name: 'disabled owner gateway',
        endpoint: fixedEndpoint,
        model: '',
        localToken: 'fixed-first-gateway-secret',
        cliBin: '',
      }),
      new Date().toISOString()
    );
    db.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(disabledOwner.id);
    assert.equal(activeAdmin.status, 'active');

    const baseDeployment = {
      mode: 'cloud-fixed' as const,
      fixedEndpoint,
      allowLoopbackHttp: true,
      allowedOutboundHosts: ['127.0.0.1'],
    };
    const missingOwnerId = 'usr_missing_fixed_owner';
    const missingBridge = new LocalAgentBridge(db, {
      ...baseDeployment,
      ownerUserId: missingOwnerId,
    });
    assert.equal(missingBridge.resolveOwnerUserId(), null);
    assert.equal(missingBridge.getConfig().mode, 'disabled');
    assert.equal(missingBridge.isConfigured(), false);
    assert.equal(missingBridge.isConfigured(missingOwnerId), false);
    await assert.rejects(
      () =>
        missingBridge.ask({
          messages: [{ role: 'user', content: 'must-not-send-missing' }],
        }),
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === 'local_agent_unavailable'
    );
    assert.equal((await missingBridge.testConnection()).ok, false);
    assert.equal(gatewayHits, 0);

    const disabledBridge = new LocalAgentBridge(db, {
      ...baseDeployment,
      ownerUserId: disabledOwner.id,
    });
    assert.equal(disabledBridge.resolveOwnerUserId(), null);
    assert.equal(disabledBridge.getConfig().mode, 'disabled');
    assert.equal(disabledBridge.isConfigured(), false);
    assert.equal(disabledBridge.isConfigured(disabledOwner.id), false);
    await assert.rejects(
      () =>
        disabledBridge.ask({
          messages: [{ role: 'user', content: 'must-not-send-disabled' }],
        }),
      (err: unknown) =>
        err instanceof DomainError &&
        err.status === 503 &&
        err.code === 'local_agent_unavailable'
    );
    assert.equal((await disabledBridge.testConnection()).ok, false);
    assert.equal(gatewayHits, 0);
  } finally {
    const gatewayToClose = gateway;
    if (gatewayToClose) {
      await new Promise<void>((resolve) => gatewayToClose.close(() => resolve()));
    }
    db.close();
  }
});

test('Access boundaries: cloud-fixed explicit active owner without saved config still uses fixed endpoint', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  let gateway: ReturnType<typeof createHttpServer> | null = null;
  try {
    const owner = createUser(db, {
      username: 'fixed-unsaved-owner',
      password: 'synthetic-fixed-first-pass',
      role: 'super_admin',
    });
    let gatewayHits = 0;
    let receivedAuth = '';
    const gatewayServer = createHttpServer((req, res) => {
      gatewayHits += 1;
      receivedAuth = String(req.headers.authorization ?? '');
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'gateway-ok' } }],
          })
        );
      });
    });
    gateway = gatewayServer;
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (gatewayServer.address() as AddressInfo).port;
    const fixedEndpoint = `http://127.0.0.1:${port}/v1`;
    const bridge = new LocalAgentBridge(db, {
      mode: 'cloud-fixed',
      ownerUserId: owner.id,
      fixedEndpoint,
      allowLoopbackHttp: true,
      allowedOutboundHosts: ['127.0.0.1'],
    });

    assert.equal(bridge.resolveOwnerUserId(), owner.id);
    assert.equal(bridge.isConfigured(), true);
    const effective = bridge.getConfig();
    assert.equal(effective.mode, 'openai_compat');
    assert.equal(effective.endpoint, fixedEndpoint);
    assert.equal(effective.localToken, '');
    const testResult = await bridge.testConnection();
    assert.equal(testResult.ok, true);
    assert.equal(testResult.reply, 'gateway-ok');
    assert.equal(gatewayHits, 1);
    const reply = await bridge.ask({
      messages: [{ role: 'user', content: 'ping-unsaved-owner' }],
    });
    assert.equal(reply, 'gateway-ok');
    assert.equal(gatewayHits, 2);
    assert.equal(receivedAuth, '');
  } finally {
    const gatewayToClose = gateway;
    if (gatewayToClose) {
      await new Promise<void>((resolve) => gatewayToClose.close(() => resolve()));
    }
    db.close();
  }
});

test('Access boundaries: SSE revalidates ai.chat permission per event after admin limit change', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'sse-chat-user',
    password: '{{SECRET_gh12ij34}}',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'sse-chat-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const sseHub = new SseHub();
  const { app } = createApiApp({ db, sseHub });
  const server = await startAppServer(app);
  const stream = connectSse(server.baseUrl, tok.plainToken);
  const ts = new Date().toISOString();
  const aiJob = (jobId: string, detail: string): SseEvent => ({
    type: 'ai.job_progress',
    jobId,
    scopeId: 'global',
    status: 'running',
    stage: 'thinking',
    detail,
    round: 1,
    elapsedMs: 10,
    timestamp: ts,
  });
  try {
    await stream.ready;
    await stream.waitFor((e) => e.event === 'connected');
    sseHub.broadcastToUsers([user.id], aiJob('job_before', 'before'));
    await stream.waitFor((e) => e.event === 'ai.job_progress');

    const row = db.prepare('SELECT ai_policy_json FROM users WHERE id = ?').get(user.id) as {
      ai_policy_json: string;
    };
    const raw = JSON.parse(row.ai_policy_json) as Record<string, unknown>;
    const limits =
      raw.limits && typeof raw.limits === 'object' && !Array.isArray(raw.limits)
        ? (raw.limits as Record<string, unknown>)
        : {};
    raw.limits = { ...limits, chat: false };
    db.prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?').run(
      JSON.stringify(raw),
      user.id
    );

    const actorBefore = resolveBearerTokenActor(db, tok.plainToken);
    assert.ok(actorBefore);
    const refreshed = refreshActorFromDb(db, actorBefore, undefined);
    assert.ok(refreshed);
    assert.equal(refreshed.aiPolicy.chat, false);
    assert.equal(refreshed.aiLimits?.chat, false);

    sseHub.broadcastToUsers([user.id], aiJob('job_after', 'after'));
    sseHub.broadcastToUsers([user.id], {
      type: 'mutation',
      actionName: 'inbox.confirm',
      entityType: 'inbox',
      entityId: 'ibx_after',
      actorId: user.id,
      timestamp: ts,
    });
    sseHub.broadcastToUsers([user.id], {
      type: 'mutation',
      actionName: 'task.create',
      entityType: 'task',
      entityId: 'tsk_after',
      actorId: user.id,
      timestamp: ts,
    });
    await stream.waitFor(
      (e) =>
        e.event === 'mutation' &&
        (e.data as { entityId?: string } | null)?.entityId === 'tsk_after'
    );
    await stream.sleep(150);
    assert.equal(
      stream.events.some(
        (e) =>
          e.event === 'ai.job_progress' &&
          (e.data as { jobId?: string } | null)?.jobId === 'job_after'
      ),
      false,
      'revoked ai.chat must stop AI job events immediately'
    );
    assert.equal(
      stream.events.some(
        (e) =>
          e.event === 'mutation' &&
          (e.data as { entityId?: string } | null)?.entityId === 'ibx_after'
      ),
      false,
      'revoked ai.chat must stop inbox chat suggestion mutations'
    );
    assert.equal(
      stream.events.some(
        (e) =>
          e.event === 'mutation' &&
          (e.data as { entityId?: string } | null)?.entityId === 'tsk_after'
      ),
      true
    );
  } finally {
    stream.close();
    await new Promise((r) => setTimeout(r, 50));
    await server.close();
    db.close();
  }
});

test('Access boundaries: legacy idempotency purge failure rolls back and blocks database init', () => {
  const tmpDir = makeTempDir('wb-access-purge-');
  const dbPath = join(tmpDir, 'purge.sqlite');
  try {
    const db = openDatabase(dbPath, { initSchema: true });
    const user = createUser(db, {
      username: 'purge-user',
      password: '{{SECRET_kl12mn34}}',
      role: 'super_admin',
    });
    db.prepare(
      `INSERT INTO idempotency_keys (user_id, idempotency_key, action_name, fingerprint, response_json, created_at)
       VALUES (?, 'legacy-purge-key', 'user.token.create', 'fp', ?, ?)`
    ).run(
      user.id,
      JSON.stringify({ ok: true, data: { token: { plainToken: '{{SECRET_legacysecret}}' } } }),
      new Date().toISOString()
    );
    db.exec(
      `CREATE TRIGGER fail_legacy_purge BEFORE DELETE ON idempotency_keys
       BEGIN SELECT RAISE(ABORT, 'synthetic purge failure'); END;`
    );
    db.close();

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
    try {
      assert.throws(
        () => openDatabase(dbPath, { initSchema: true }),
        /synthetic purge failure|purge/i
      );
      assert.equal(
        warnings.some((w) => w.includes('removed')),
        false,
        'warning must only be logged after a successful commit'
      );
    } finally {
      console.warn = originalWarn;
    }
    const checkDb = new DatabaseSync(dbPath);
    const row = checkDb
      .prepare(
        "SELECT COUNT(*) AS c FROM idempotency_keys WHERE idempotency_key = 'legacy-purge-key'"
      )
      .get() as { c: number };
    assert.equal(Number(row.c), 1);
    checkDb.close();

    const mem = openDatabase(':memory:', { initSchema: true });
    try {
      const u = createUser(mem, {
        username: 'purge-mem',
        password: '{{SECRET_op12qr34}}',
        role: 'super_admin',
      });
      mem
        .prepare(
          `INSERT INTO idempotency_keys (user_id, idempotency_key, action_name, fingerprint, response_json, created_at)
           VALUES (?, 'qo-key', 'user.token.create', 'fp', '{}', ?)`
        )
        .run(u.id, new Date().toISOString());
      mem.exec('PRAGMA query_only = ON');
      assert.throws(() => purgeLegacySensitiveIdempotencyCache(mem));
      mem.exec('PRAGMA query_only = OFF');
      const count = mem
        .prepare("SELECT COUNT(*) AS c FROM idempotency_keys WHERE idempotency_key = 'qo-key'")
        .get() as { c: number };
      assert.equal(Number(count.c), 1);
    } finally {
      mem.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Access boundaries: token.create idempotency presence and replay context validation', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const admin = createUser(db, {
      username: 'idem-presence-admin',
      password: '{{SECRET_st12uv34}}',
      role: 'super_admin',
    });
    const guest = createUser(db, {
      username: 'idem-presence-guest',
      password: '{{SECRET_wx12yz34}}',
      role: 'guest',
    });
    const member = createUser(db, {
      username: 'idem-presence-member',
      password: '{{SECRET_ab34cd56}}',
      role: 'member',
      aiPolicy: { directWrite: true },
    });
    const { app, actionEngine } = createApiApp({ db, edition: 'enterprise' });
    const adminActor = actorFromUser(admin, { allowDirectWrite: true });
    const guestActor = actorFromUser(guest);

    // Key presence (including empty/whitespace) returns 400 before permission or cache checks.
    for (const key of ['', '   ']) {
      assert.throws(
        () =>
          actionEngine.execute({
            actionName: 'user.token.create',
            actor: guestActor,
            via: 'web',
            idempotencyKey: key,
            payload: { name: 'guest-blocked', scopes: ['full'], allowDirectWrite: false },
          }),
        (err: unknown) => err instanceof DomainError && err.status === 400
      );
      assert.throws(
        () =>
          actionEngine.execute({
            actionName: 'user.token.create',
            actor: adminActor,
            via: 'web',
            idempotencyKey: key,
            payload: { name: 'admin-blocked', scopes: ['full'], allowDirectWrite: false },
          }),
        (err: unknown) => err instanceof DomainError && err.status === 400
      );
    }
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'user.token.create',
          actor: guestActor,
          via: 'web',
          payload: { name: 'guest-denied', scopes: ['full'], allowDirectWrite: false },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );

    const adminTok = createUserApiToken(db, {
      userId: admin.id,
      name: 'idem-presence-token',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const authHeaders = jsonHeaders(adminTok.plainToken);
    for (const body of [
      {
        via: 'web',
        idempotencyKey: '',
        payload: { name: 'http-empty', scopes: ['full'], allowDirectWrite: false },
      },
      {
        via: 'web',
        idempotencyKey: '   ',
        payload: { name: 'http-space', scopes: ['full'], allowDirectWrite: false },
      },
    ]) {
      const res = await app.request('http://127.0.0.1/api/actions/user.token.create', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400);
    }
    const headerRes = await app.request('http://127.0.0.1/api/actions/user.token.create', {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': '   ' },
      body: JSON.stringify({
        via: 'web',
        payload: { name: 'http-header', scopes: ['full'], allowDirectWrite: false },
      }),
    });
    assert.equal(headerRes.status, 400);
    const blockedNames = (
      db
        .prepare(
          "SELECT name FROM api_tokens WHERE name LIKE 'http-%' OR name IN ('guest-blocked','admin-blocked','guest-denied')"
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    assert.deepEqual(blockedNames, []);

    // task.update replay enforces widget field whitelist; allowed fields still replay.
    const memberActor = actorFromUser(member, { allowDirectWrite: true });
    const fullTok = createUserApiToken(db, {
      userId: member.id,
      name: 'idem-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const widgetTok = createUserApiToken(db, {
      userId: member.id,
      name: 'idem-widget',
      scopes: ['widget:rw'],
      allowDirectWrite: true,
    });
    const fullActor = resolveBearerTokenActor(db, fullTok.plainToken);
    const widgetActor = resolveBearerTokenActor(db, widgetTok.plainToken);
    assert.ok(fullActor && widgetActor);
    const task = actionEngine.execute({
      actionName: 'task.create',
      actor: memberActor,
      via: 'web',
      payload: { title: 'replay whitelist task' },
    });
    const taskId = (task.data.task as { id: string }).id;
    const firstUpdate = actionEngine.execute({
      actionName: 'task.update',
      actor: fullActor,
      idempotencyKey: 'idem-task-note',
      payload: { id: taskId, note: 'cached note' },
    });
    assert.equal(firstUpdate.ok, true);
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'task.update',
          actor: widgetActor,
          idempotencyKey: 'idem-task-note',
          payload: { id: taskId, note: 'cached note' },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );
    const widgetAllowed = actionEngine.execute({
      actionName: 'task.update',
      actor: widgetActor,
      idempotencyKey: 'idem-task-status',
      payload: { id: taskId, status: 'doing' },
    });
    assert.equal(widgetAllowed.ok, true);
    const widgetReplay = actionEngine.execute({
      actionName: 'task.update',
      actor: widgetActor,
      idempotencyKey: 'idem-task-status',
      payload: { id: taskId, status: 'doing' },
    });
    assert.equal(widgetReplay.replayed, true);

    // Creation result resources are revalidated for ownership/visibility on replay.
    const owner2 = createUser(db, {
      username: 'idem-owner2',
      password: '{{SECRET_ef56gh78}}',
      role: 'member',
    });
    const owner2Actor = actorFromUser(owner2, { allowDirectWrite: true });
    const sharedProject = actionEngine.execute({
      actionName: 'project.create',
      actor: owner2Actor,
      via: 'web',
      payload: { name: '共享复核项目', visibility: 'shared' },
    });
    const sharedProjectId = (sharedProject.data.project as { id: string }).id;
    db.prepare(
      `INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, 'editor', ?)`
    ).run(sharedProjectId, member.id, new Date().toISOString());
    const createdInShared = actionEngine.execute({
      actionName: 'task.create',
      actor: memberActor,
      via: 'web',
      idempotencyKey: 'idem-shared-task',
      payload: { title: '共享任务', projectId: sharedProjectId },
    });
    assert.equal(createdInShared.ok, true);
    db.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(
      sharedProjectId,
      member.id
    );
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'task.create',
          actor: memberActor,
          via: 'web',
          idempotencyKey: 'idem-shared-task',
          payload: { title: '共享任务', projectId: sharedProjectId },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );
    const sharedTaskCount = (
      db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE project_id = ?').get(sharedProjectId) as {
        c: number;
      }
    ).c;
    assert.equal(Number(sharedTaskCount), 1);

    const capture = actionEngine.execute({
      actionName: 'capture.create',
      actor: memberActor,
      via: 'web',
      idempotencyKey: 'idem-capture-owner',
      payload: { content: '归属复核' },
    });
    const captureId = (capture.data.capture as { id: string }).id;
    db.prepare('UPDATE captures SET owner_id = ? WHERE id = ?').run(owner2.id, captureId);
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'capture.create',
          actor: memberActor,
          via: 'web',
          idempotencyKey: 'idem-capture-owner',
          payload: { content: '归属复核' },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );
  } finally {
    db.close();
  }
});

test('Access boundaries: relay stage whitelist and restricted settings projection fail closed', () => {
  assert.equal(normalizeRelayStage('memory_search'), 'memory_search');
  assert.equal(normalizeRelayStage('history_search'), 'history_search');
  assert.equal(normalizeRelayStage('DONE'), 'done');
  assert.equal(normalizeRelayStage('queued'), 'queued');
  assert.equal(normalizeRelayStage('arbitrary <script> stage'), 'thinking');
  assert.equal(normalizeRelayStage(''), 'thinking');
  assert.equal(normalizeRelayStage(null), 'thinking');
  assert.equal(normalizeRelayStage(42), 'thinking');

  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const user = createUser(db, {
      username: 'projection-user',
      password: '{{SECRET_ij12kl34}}',
      role: 'super_admin',
    });
    const settings = {
      stage_templates: { 通用项目: ['进行中'] },
      work_schedule: { start: '09:00', end: '18:00' },
      desktop_notifications: { enabled: true },
      private_custom_setting: { note: 'synthetic-private' },
    };
    const unknownScopeActor: Actor = {
      ...actorFromUser(user),
      authType: 'token',
      tokenScopes: ['legacy:unknown'] as unknown as Actor['tokenScopes'],
      allowDirectWrite: false,
    };
    assert.deepEqual(projectSettingsForActor(settings, unknownScopeActor), {});
    const widgetActor: Actor = {
      ...actorFromUser(user),
      authType: 'token',
      tokenScopes: ['widget:rw'],
      allowDirectWrite: false,
    };
    assert.deepEqual(projectSettingsForActor(settings, widgetActor), {
      desktop_notifications: { enabled: true },
    });
    const agentActor: Actor = {
      ...actorFromUser(user),
      authType: 'token',
      tokenScopes: ['agent:read'],
      allowDirectWrite: false,
    };
    assert.deepEqual(
      Object.keys(projectSettingsForActor(settings, agentActor)).sort(),
      ['desktop_notifications', 'stage_templates', 'work_schedule']
    );
  } finally {
    db.close();
  }
});

test('Access boundaries: legacy limits migration and admin-created limits stay admin-managed', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const legacyFalse = createUser(db, {
      username: 'legacy-false-user',
      password: 'synthetic-pass-legacy-false',
      role: 'member',
    });
    db.prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?').run(
      JSON.stringify({
        chat: false,
        directWrite: false,
        hostMemory: false,
        hostDocs: false,
        dailyLimit: 12,
        allowedModels: [],
      }),
      legacyFalse.id
    );
    const mappedLegacyFalse = mapUserRow(
      db.prepare('SELECT * FROM users WHERE id = ?').get(legacyFalse.id) as unknown as Parameters<
        typeof mapUserRow
      >[0]
    );
    assert.equal(mappedLegacyFalse.aiPolicy.chat, false);
    assert.equal(mappedLegacyFalse.aiPolicy.directWrite, false);
    assert.equal(mappedLegacyFalse.aiLimits?.chat, false);
    assert.equal(mappedLegacyFalse.aiLimits?.directWrite, false);

    const { actionEngine } = createApiApp({ db, edition: 'enterprise' });
    const legacyActor = actorFromUser(mappedLegacyFalse, { allowDirectWrite: true });
    const selfReopen = actionEngine.execute({
      actionName: 'user.policy.update_self',
      actor: legacyActor,
      via: 'web',
      payload: { aiPolicy: { chat: true, directWrite: true } },
    });
    const reopenedUser = selfReopen.data.user as User;
    assert.equal(reopenedUser.aiPolicy.chat, false);
    assert.equal(reopenedUser.aiPolicy.directWrite, false);
    assert.equal(reopenedUser.aiLimits?.chat, false);
    assert.equal(reopenedUser.aiLimits?.directWrite, false);

    // Legacy '{}' rows with no explicit policy keep role defaults (not falsely locked off).
    const legacyEmpty = createUser(db, {
      username: 'legacy-empty-user',
      password: 'synthetic-pass-legacy-empty',
      role: 'member',
    });
    db.prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?').run('{}', legacyEmpty.id);
    const mappedLegacyEmpty = mapUserRow(
      db.prepare('SELECT * FROM users WHERE id = ?').get(legacyEmpty.id) as unknown as Parameters<
        typeof mapUserRow
      >[0]
    );
    assert.equal(mappedLegacyEmpty.aiPolicy.chat, true);
    assert.equal(mappedLegacyEmpty.aiPolicy.directWrite, false);
    assert.equal(mappedLegacyEmpty.aiLimits?.chat, true);
    assert.equal(mappedLegacyEmpty.aiLimits?.directWrite, true);

    // Admin account creation persists boolean restrictions into admin limits.
    const admin = createUser(db, {
      username: 'legacy-limits-admin',
      password: 'synthetic-pass-limits-admin',
      role: 'super_admin',
    });
    const adminActor = actorFromUser(admin, { allowDirectWrite: true });
    const created = actionEngine.execute({
      actionName: 'admin.user.create',
      actor: adminActor,
      via: 'web',
      payload: {
        username: 'created-limited-user',
        password: 'synthetic-pass-created-limited',
        role: 'member',
        aiPolicy: { chat: false, directWrite: false },
      },
    });
    const createdUser = created.data.user as User;
    assert.equal(createdUser.aiPolicy.chat, false);
    assert.equal(createdUser.aiPolicy.directWrite, false);
    assert.equal(createdUser.aiLimits?.chat, false);
    assert.equal(createdUser.aiLimits?.directWrite, false);
    const rawCreated = JSON.parse(
      (
        db.prepare('SELECT ai_policy_json FROM users WHERE id = ?').get(createdUser.id) as {
          ai_policy_json: string;
        }
      ).ai_policy_json
    ) as { limits: { chat: boolean; directWrite: boolean } };
    assert.equal(rawCreated.limits.chat, false);
    assert.equal(rawCreated.limits.directWrite, false);
    const createdSelf = actionEngine.execute({
      actionName: 'user.policy.update_self',
      actor: actorFromUser(createdUser, { allowDirectWrite: true }),
      via: 'web',
      payload: { aiPolicy: { chat: true, directWrite: true } },
    });
    const createdSelfUser = createdSelf.data.user as User;
    assert.equal(createdSelfUser.aiPolicy.chat, false);
    assert.equal(createdSelfUser.aiPolicy.directWrite, false);
  } finally {
    db.close();
  }
});

test('Access boundaries: personal legacy accounts can self-enable direct write while explicit limits stay locked', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const personalLegacy = createUser(db, {
      username: 'personal-legacy-direct',
      password: 'legacy-personal-pass-1',
      role: 'super_admin',
    });
    db.prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?').run(
      JSON.stringify({
        chat: true,
        directWrite: false,
        hostMemory: false,
        hostDocs: false,
        dailyLimit: 0,
        allowedModels: [],
      }),
      personalLegacy.id
    );
    const session = createSession(db, personalLegacy.id);
    const { app } = createApiApp({ db, edition: 'personal' });
    const selfUpdate = await app.request(
      'http://127.0.0.1/api/actions/user.policy.update_self',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': session.csrfToken,
          cookie: `${SESSION_COOKIE_NAME}=${session.sessionId}`
        },
        body: JSON.stringify({ via: 'web', payload: { aiPolicy: { directWrite: true } } }),
      }
    );
    assert.equal(selfUpdate.status, 200);
    const selfBody = (await selfUpdate.json()) as { data?: { user?: User } };
    assert.equal(selfBody.data?.user?.aiPolicy.directWrite, true);
    assert.equal(selfBody.data?.user?.aiLimits?.directWrite, true);
    const rawPersonal = JSON.parse(
      (
        db.prepare('SELECT ai_policy_json FROM users WHERE id = ?').get(personalLegacy.id) as {
          ai_policy_json: string;
        }
      ).ai_policy_json
    ) as { directWrite: boolean; limits?: { directWrite: boolean } };
    assert.equal(rawPersonal.directWrite, true);
    assert.equal(rawPersonal.limits?.directWrite, true);
    const resolved = resolveSessionActor(db, session.sessionId, 'personal');
    assert.ok(resolved);
    assert.equal(resolved.actor.aiPolicy.directWrite, true);

    // Explicit limits are preserved verbatim even in personal edition.
    const personalExplicit = createUser(db, {
      username: 'personal-explicit-limit',
      password: 'legacy-personal-pass-2',
      role: 'super_admin',
    });
    db.prepare('UPDATE users SET ai_policy_json = ? WHERE id = ?').run(
      JSON.stringify({
        chat: true,
        directWrite: true,
        hostMemory: false,
        hostDocs: false,
        dailyLimit: 0,
        allowedModels: [],
        limits: { chat: true, directWrite: false, hostMemory: false, hostDocs: false },
      }),
      personalExplicit.id
    );
    const explicitSession = createSession(db, personalExplicit.id);
    const explicitUpdate = await app.request(
      'http://127.0.0.1/api/actions/user.policy.update_self',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': explicitSession.csrfToken,
          cookie: `${SESSION_COOKIE_NAME}=${explicitSession.sessionId}`
        },
        body: JSON.stringify({ via: 'web', payload: { aiPolicy: { directWrite: true } } }),
      }
    );
    assert.equal(explicitUpdate.status, 200);
    const explicitBody = (await explicitUpdate.json()) as { data?: { user?: User } };
    assert.equal(explicitBody.data?.user?.aiPolicy.directWrite, false);
    assert.equal(explicitBody.data?.user?.aiLimits?.directWrite, false);
  } finally {
    db.close();
  }
});

test('Access boundaries: desktop auth uses server-side handshake flag, never legacy user_agent', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const user = createUser(db, {
      username: 'desktop-legacy-user',
      password: 'synthetic-pass-desktop-legacy',
      role: 'super_admin',
    });
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO sessions (id, user_id, csrf_token, expires_at, created_at, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'ses_legacy_forged_ua',
      user.id,
      'csrf-legacy-forged',
      new Date(Date.now() + 600_000).toISOString(),
      ts,
      'standalone-desktop:forged-legacy-agent'
    );
    const legacyResolved = resolveSessionActor(db, 'ses_legacy_forged_ua');
    assert.ok(legacyResolved);
    assert.equal(legacyResolved.actor.desktopAuth, false);
    const legacyRefreshed = refreshActorFromDb(
      db,
      legacyResolved.actor,
      'ses_legacy_forged_ua'
    );
    assert.ok(legacyRefreshed);
    assert.equal(legacyRefreshed.desktopAuth, false);
    const rawSession = db
      .prepare("SELECT desktop_auth FROM sessions WHERE id = 'ses_legacy_forged_ua'")
      .get() as { desktop_auth: number };
    assert.equal(Number(rawSession.desktop_auth), 0);

    const login = authenticatePasswordLogin(
      db,
      'desktop-legacy-user',
      'synthetic-pass-desktop-legacy',
      'standalone-desktop:spoofed-login'
    );
    const loginResolved = resolveSessionActor(db, login.sessionId);
    assert.ok(loginResolved);
    assert.equal(loginResolved.actor.desktopAuth, false);

    const trustedSession = createSession(db, user.id, 'desktop-shell', undefined, true);
    const trustedResolved = resolveSessionActor(db, trustedSession.sessionId);
    assert.ok(trustedResolved);
    assert.equal(trustedResolved.actor.desktopAuth, true);
    const trustedRefreshed = refreshActorFromDb(
      db,
      trustedResolved.actor,
      trustedSession.sessionId
    );
    assert.ok(trustedRefreshed);
    assert.equal(trustedRefreshed.desktopAuth, true);

    const handshakeSecret = 'synthetic-desktop-handshake-secret';
    const { app } = createApiApp({
      db,
      standaloneDesktop: true,
      bindHost: '127.0.0.1',
      standaloneHandshakeSecret: handshakeSecret,
    });
    const bootRes = await app.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
      method: 'POST',
      headers: { 'x-workbench-standalone': handshakeSecret },
    });
    assert.equal(bootRes.status, 200);
    const cookie = (bootRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const sessionId = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
    assert.ok(sessionId);
    const bootSession = resolveSessionActor(db, sessionId);
    assert.ok(bootSession);
    assert.equal(bootSession.actor.desktopAuth, true);
    const bootRow = db
      .prepare('SELECT desktop_auth FROM sessions WHERE id = ?')
      .get(sessionId) as { desktop_auth: number };
    assert.equal(Number(bootRow.desktop_auth), 1);
  } finally {
    db.close();
  }
});

test('Access boundaries: pinned outbound retries only pre-send connect failures and never re-POSTs', async () => {
  let hits1 = 0;
  let hits2 = 0;
  let firstMode: 'destroy' | '500' = 'destroy';
  const firstServer = createHttpServer((req, res) => {
    hits1 += 1;
    req.resume();
    req.on('end', () => {
      if (firstMode === 'destroy') {
        req.socket.destroy();
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'synthetic upstream failure' }));
    });
  });
  const secondServer = createHttpServer((req, res) => {
    hits2 += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const retryServer = createHttpServer((req, res) => {
    hits2 += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const listen = (server: ReturnType<typeof createHttpServer>, host: string, port = 0) =>
    new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
    });
  const secondPort = await listen(secondServer, '127.0.0.2');
  await listen(firstServer, '127.0.0.1', secondPort);
  try {
    const url = `http://gateway.example.test:${secondPort}/v1/chat`;
    // First IP receives POST and disconnects: never retry to the second IP.
    await assert.rejects(() =>
      fetchPinnedOutbound(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: 'first-ip-disconnect' }),
        },
        ['127.0.0.1', '127.0.0.2']
      )
    );
    assert.equal(hits1, 1);
    assert.equal(hits2, 0);

    // First IP receives POST and returns HTTP 500: response is returned, no retry.
    firstMode = '500';
    const errRes = await fetchPinnedOutbound(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'first-ip-500' }),
      },
      ['127.0.0.1', '127.0.0.2']
    );
    assert.equal(errRes.status, 500);
    assert.equal(hits1, 2);
    assert.equal(hits2, 0);

    // Connection refused before any request bytes are sent may fall through to the next IP.
    const retryPort = await getFreePort();
    await listen(retryServer, '127.0.0.2', retryPort);
    const okRes = await fetchPinnedOutbound(
      `http://gateway.example.test:${retryPort}/v1/chat`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'connect-refused-retry' }),
      },
      ['127.0.0.1', '127.0.0.2']
    );
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true });
    assert.equal(hits2, 1);
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => firstServer.close(() => resolve())),
      new Promise<void>((resolve) => secondServer.close(() => resolve())),
      new Promise<void>((resolve) => retryServer.close(() => resolve())),
    ]);
  }
});

test('Access boundaries: disabling or clearing the gateway address drops unbound tokens; reuse needs equal valid addresses', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const user = createUser(db, {
      username: 'secret-clear-owner',
      password: 'synthetic-pass-secret-clear',
      role: 'super_admin',
    });
    const oldSecret = 'synthetic-old-gateway-secret';
    const newSecret = 'synthetic-new-gateway-secret';
    const desktopSecret = 'synthetic-desktop-secret-clear';
    const desktopHeaders = {
      'content-type': 'application/json',
      'x-workbench-standalone': desktopSecret,
    };
    const { app } = createApiApp({
      db,
      standaloneDesktop: true,
      bindHost: '127.0.0.1',
      standaloneHandshakeSecret: desktopSecret,
      localAgentDeployment: { mode: 'standalone', allowLoopbackHttp: true, allowCli: true },
    });
    const postDesktopAction = async (payload: Record<string, unknown>) => {
      const res = await app.request('http://127.0.0.1/api/actions/user.settings.update', {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({
          via: 'web',
          payload: { key: 'local_agent_config', value: payload },
        }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const savedA = await postDesktopAction({
      mode: 'openai_compat',
      endpoint: 'http://127.0.0.1:12351/v1',
      model: 'model-a',
      localToken: oldSecret,
    });
    assert.equal(savedA.status, 200);
    assert.equal(readLocalAgentConfig(db, user.id).localToken, oldSecret);

    // Explicitly clear the bound address: the unbound token must be dropped immediately.
    const cleared = await postDesktopAction({
      mode: 'openai_compat',
      endpoint: '',
    });
    assert.equal(cleared.status, 200);
    assert.equal(JSON.stringify(cleared.body).includes(oldSecret), false);
    assert.equal(readLocalAgentConfig(db, user.id).localToken, '');
    assert.equal(readLocalAgentConfig(db, user.id).endpoint, '');

    // Setting address B without a token succeeds only with no residual old secret.
    const savedB = await postDesktopAction({
      mode: 'openai_compat',
      endpoint: 'http://127.0.0.1:12352/v1',
    });
    assert.equal(savedB.status, 200);
    const configB = readLocalAgentConfig(db, user.id);
    assert.equal(configB.endpoint, 'http://127.0.0.1:12352/v1');
    assert.equal(configB.localToken, '');

    // Re-save token on B, then disable the bridge: token must be cleared again.
    const withTokenB = await postDesktopAction({
      mode: 'openai_compat',
      endpoint: 'http://127.0.0.1:12352/v1',
      localToken: newSecret,
    });
    assert.equal(withTokenB.status, 200);
    assert.equal(readLocalAgentConfig(db, user.id).localToken, newSecret);
    const disabled = await postDesktopAction({ mode: 'disabled' });
    assert.equal(disabled.status, 200);
    assert.equal(readLocalAgentConfig(db, user.id).localToken, '');

    // Re-enabling the same endpoint without re-entering a token keeps it empty.
    const reenabled = await postDesktopAction({
      mode: 'openai_compat',
      endpoint: 'http://127.0.0.1:12352/v1',
    });
    assert.equal(reenabled.status, 200);
    assert.equal(readLocalAgentConfig(db, user.id).localToken, '');

    // Empty legacy address with a stored token + a new address without token must be rejected.
    const loopbackPolicy = { allowLoopbackHttp: true, allowedHosts: ['127.0.0.1'] };
    const legacyExisting = {
      mode: 'openai_compat' as const,
      name: '',
      endpoint: '',
      model: '',
      localToken: oldSecret,
      cliBin: '',
    };
    assert.throws(
      () =>
        normalizeLocalAgentConfig(
          { mode: 'openai_compat', endpoint: 'http://127.0.0.1:12353/v1' },
          legacyExisting,
          loopbackPolicy
        ),
      /网关地址已变更，请重新填写本地网关令牌/
    );
    const clearedLegacy = normalizeLocalAgentConfig(
      { clearLocalToken: true },
      legacyExisting,
      loopbackPolicy
    );
    assert.equal(clearedLegacy.localToken, '');
  } finally {
    db.close();
  }
});

test('Access boundaries: SSE blocks calendar reminders and calendar mutations after calendar.read revocation', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, {
    username: 'sse-calendar-user',
    password: 'synthetic-pass-sse-calendar',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'sse-calendar-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const sseHub = new SseHub();
  const { app } = createApiApp({ db, sseHub });
  const server = await startAppServer(app);
  const stream = connectSse(server.baseUrl, tok.plainToken);
  const ts = new Date().toISOString();
  const reminder = (eventId: string, title: string): SseEvent => ({
    type: 'calendar.reminder',
    eventId,
    title,
    startDate: '2026-12-27',
    startTime: '09:00',
    minutesBefore: 10,
    summaryZh: '日程提醒',
    timestamp: ts,
  });
  try {
    await stream.ready;
    await stream.waitFor((e) => e.event === 'connected');
    sseHub.broadcastToUsers([user.id], reminder('evt_cal_before', '撤权前日程'));
    await stream.waitFor(
      (e) =>
        e.event === 'calendar.reminder' &&
        (e.data as { eventId?: string } | null)?.eventId === 'evt_cal_before'
    );

    const row = db
      .prepare('SELECT module_flags_json FROM users WHERE id = ?')
      .get(user.id) as { module_flags_json: string };
    const raw = JSON.parse(row.module_flags_json) as Record<string, unknown>;
    db.prepare('UPDATE users SET module_flags_json = ? WHERE id = ?').run(
      JSON.stringify({ ...raw, calendar: false }),
      user.id
    );

    sseHub.broadcastToUsers([user.id], reminder('evt_cal_after', '撤权后日程'));
    sseHub.broadcastToUsers([user.id], {
      type: 'mutation',
      actionName: 'event.create',
      entityType: 'event',
      entityId: 'evt_cal_mutation_after',
      actorId: user.id,
      timestamp: ts,
    });
    sseHub.broadcastToUsers([user.id], {
      type: 'mutation',
      actionName: 'task.create',
      entityType: 'task',
      entityId: 'tsk_sse_cal_alive',
      actorId: user.id,
      timestamp: ts,
    });
    await stream.waitFor(
      (e) =>
        e.event === 'mutation' &&
        (e.data as { entityId?: string } | null)?.entityId === 'tsk_sse_cal_alive'
    );
    await stream.sleep(150);
    assert.equal(
      stream.events.some(
        (e) =>
          e.event === 'calendar.reminder' &&
          (e.data as { eventId?: string } | null)?.eventId === 'evt_cal_after'
      ),
      false,
      'calendar reminder must be withheld after calendar.read revocation'
    );
    assert.equal(
      stream.events.some(
        (e) =>
          e.event === 'mutation' &&
          (e.data as { entityId?: string } | null)?.entityId === 'evt_cal_mutation_after'
      ),
      false,
      'calendar mutation must be withheld after calendar.read revocation'
    );
  } finally {
    stream.close();
    await new Promise((r) => setTimeout(r, 50));
    await server.close();
    db.close();
  }
});

test('Access boundaries: /api/agent/apply shares idempotency extraction and rejects token.create keys', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const admin = createUser(db, {
      username: 'agent-idem-admin',
      password: 'synthetic-pass-agent-idem-admin',
      role: 'super_admin',
    });
    const member = createUser(db, {
      username: 'agent-idem-member',
      password: 'synthetic-pass-agent-idem-member',
      role: 'member',
      aiPolicy: { directWrite: true },
    });
    const { app } = createApiApp({ db, edition: 'enterprise' });
    const memberTok = createUserApiToken(db, {
      userId: member.id,
      name: 'agent-idem-apply',
      scopes: ['agent:apply'],
      allowDirectWrite: true,
    });
    const adminTok = createUserApiToken(db, {
      userId: admin.id,
      name: 'agent-idem-admin-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });

    const bodyKeyed = {
      actionName: 'task.create',
      payload: { title: 'agent apply body idempotency task' },
      idempotencyKey: 'agent-apply-body-key',
    };
    const b1 = await app.request('http://127.0.0.1/api/agent/apply', {
      method: 'POST',
      headers: jsonHeaders(memberTok.plainToken),
      body: JSON.stringify(bodyKeyed),
    });
    assert.equal(b1.status, 200);
    const b1Json = (await b1.json()) as {
      data: { task: { id: string } };
    };
    const b2 = await app.request('http://127.0.0.1/api/agent/apply', {
      method: 'POST',
      headers: jsonHeaders(memberTok.plainToken),
      body: JSON.stringify(bodyKeyed),
    });
    assert.equal(b2.status, 200);
    const b2Json = (await b2.json()) as {
      replayed?: boolean;
      data: { task: { id: string } };
    };
    assert.equal(b2Json.replayed, true);
    assert.equal(b2Json.data.task.id, b1Json.data.task.id);

    const headerKeyed = {
      actionName: 'task.create',
      payload: { title: 'agent apply header idempotency task' },
    };
    const h1 = await app.request('http://127.0.0.1/api/agent/apply', {
      method: 'POST',
      headers: { ...jsonHeaders(memberTok.plainToken), 'Idempotency-Key': 'agent-apply-header-key' },
      body: JSON.stringify(headerKeyed),
    });
    assert.equal(h1.status, 200);
    const h2 = await app.request('http://127.0.0.1/api/agent/apply', {
      method: 'POST',
      headers: { ...jsonHeaders(memberTok.plainToken), 'X-Idempotency-Key': 'agent-apply-header-key' },
      body: JSON.stringify(headerKeyed),
    });
    assert.equal(h2.status, 200);
    const h2Json = (await h2.json()) as { replayed?: boolean };
    assert.equal(h2Json.replayed, true);
    assert.equal(
      (
        db
          .prepare("SELECT COUNT(*) AS c FROM tasks WHERE title = 'agent apply header idempotency task'")
          .get() as { c: number }
      ).c,
      1
    );

    for (const bodyKey of ['', '   ']) {
      const res = await app.request('http://127.0.0.1/api/agent/apply', {
        method: 'POST',
        headers: jsonHeaders(memberTok.plainToken),
        body: JSON.stringify({
          actionName: 'user.token.create',
          payload: { name: 'blocked-agent-token', scopes: ['full'], allowDirectWrite: false },
          idempotencyKey: bodyKey,
        }),
      });
      assert.equal(res.status, 400);
    }
    for (const headerName of ['Idempotency-Key', 'X-Idempotency-Key']) {
      const res = await app.request('http://127.0.0.1/api/agent/apply', {
        method: 'POST',
        headers: { ...jsonHeaders(adminTok.plainToken), [headerName]: '   ' },
        body: JSON.stringify({
          actionName: 'user.token.create',
          payload: { name: 'blocked-agent-token', scopes: ['full'], allowDirectWrite: false },
        }),
      });
      assert.equal(res.status, 400);
    }
    assert.equal(
      (
        db
          .prepare("SELECT COUNT(*) AS c FROM api_tokens WHERE name = 'blocked-agent-token'")
          .get() as { c: number }
      ).c,
      0
    );
  } finally {
    db.close();
  }
});

test('Access boundaries: replay validates nested sub-action permissions, field whitelist, and applied.tasks ownership', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const member = createUser(db, {
      username: 'replay-nested-member',
      password: 'synthetic-pass-replay-nested',
      role: 'member',
      aiPolicy: { directWrite: true },
    });
    const other = createUser(db, {
      username: 'replay-nested-other',
      password: 'synthetic-pass-replay-other',
      role: 'member',
    });
    const memberActor = actorFromUser(member, { allowDirectWrite: true });
    const engine = createActionEngine(db, new SseHub());

    const task = engine.execute({
      actionName: 'task.create',
      actor: memberActor,
      via: 'web',
      payload: { title: '嵌套更新重放目标' },
    });
    const taskId = (task.data.task as { id: string }).id;
    const proposed = engine.execute({
      actionName: 'inbox.propose',
      actor: memberActor,
      via: 'web',
      payload: {
        projectId: null,
        targetAction: 'task.update',
        payload: { id: taskId, note: '嵌套重放备注' },
        summaryZh: '嵌套更新建议',
      },
    });
    const suggestionId = (proposed.data.suggestion as { id: string }).id;
    const confirmed = engine.execute({
      actionName: 'inbox.confirm',
      actor: memberActor,
      via: 'web',
      idempotencyKey: 'idem-nested-update',
      payload: { id: suggestionId },
    });
    assert.equal(confirmed.ok, true);

    // Replay is checked against the actual nested task.update permission, not task.create.
    const denyTaskUpdate = createActionEngine(db, new SseHub(), {
      policyEvaluator: {
        can: (actor, permission: Permission, ctx) =>
          permission === 'task.update' ? false : can(actor, permission, ctx),
      },
    });
    assert.throws(
      () =>
        denyTaskUpdate.execute({
          actionName: 'inbox.confirm',
          actor: memberActor,
          via: 'web',
          idempotencyKey: 'idem-nested-update',
          payload: { id: suggestionId },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );
    const denyTaskCreate = createActionEngine(db, new SseHub(), {
      policyEvaluator: {
        can: (actor, permission: Permission, ctx) =>
          permission === 'task.create' ? false : can(actor, permission, ctx),
      },
    });
    const replayAllowed = denyTaskCreate.execute({
      actionName: 'inbox.confirm',
      actor: memberActor,
      via: 'web',
      idempotencyKey: 'idem-nested-update',
      payload: { id: suggestionId },
    });
    assert.equal(replayAllowed.replayed, true);

    // Nested task.update field whitelist context (note field) reaches the evaluator.
    const denyNoteField = createActionEngine(db, new SseHub(), {
      policyEvaluator: {
        can: (actor, permission: Permission, ctx) =>
          permission === 'task.update' && ctx?.updateFields?.includes('note')
            ? false
            : can(actor, permission, ctx),
      },
    });
    assert.throws(
      () =>
        denyNoteField.execute({
          actionName: 'inbox.confirm',
          actor: memberActor,
          via: 'web',
          idempotencyKey: 'idem-nested-update',
          payload: { id: suggestionId },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );

    // Multi-step task.set_top3 confirm produces applied.tasks[]; replay revalidates every entity.
    const task1 = engine.execute({
      actionName: 'task.create',
      actor: memberActor,
      via: 'web',
      payload: { title: '多步重点任务一' },
    });
    const task2 = engine.execute({
      actionName: 'task.create',
      actor: memberActor,
      via: 'web',
      payload: { title: '多步重点任务二' },
    });
    const taskId1 = (task1.data.task as { id: string }).id;
    const taskId2 = (task2.data.task as { id: string }).id;
    const top3Proposed = engine.execute({
      actionName: 'inbox.propose',
      actor: memberActor,
      via: 'web',
      payload: {
        projectId: null,
        targetAction: 'task.set_top3',
        payload: { taskIds: [taskId1, taskId2], date: '2026-12-27', pinned: true },
        summaryZh: '多步重点建议',
      },
    });
    const top3SuggestionId = (top3Proposed.data.suggestion as { id: string }).id;
    const top3Confirmed = engine.execute({
      actionName: 'inbox.confirm',
      actor: memberActor,
      via: 'web',
      idempotencyKey: 'idem-applied-tasks',
      payload: { id: top3SuggestionId },
    });
    const applied = top3Confirmed.data.applied as { tasks?: Array<{ id: string }> };
    assert.ok(Array.isArray(applied.tasks) && applied.tasks.length === 2);
    const top3Replay = engine.execute({
      actionName: 'inbox.confirm',
      actor: memberActor,
      via: 'web',
      idempotencyKey: 'idem-applied-tasks',
      payload: { id: top3SuggestionId },
    });
    assert.equal(top3Replay.replayed, true);

    db.prepare('UPDATE tasks SET owner_id = ? WHERE id = ?').run(other.id, taskId2);
    assert.throws(
      () =>
        engine.execute({
          actionName: 'inbox.confirm',
          actor: memberActor,
          via: 'web',
          idempotencyKey: 'idem-applied-tasks',
          payload: { id: top3SuggestionId },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );
  } finally {
    db.close();
  }
});

test('Access boundaries: agent token scope helper accepts only exact enum scopes', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const user = createUser(db, {
      username: 'scope-exact-user',
      password: 'synthetic-pass-scope-exact',
      role: 'super_admin',
    });
    const base = actorFromUser(user);
    const withScopes = (scopes: Actor['tokenScopes']): Actor => ({
      ...base,
      authType: 'token',
      tokenScopes: scopes,
      allowDirectWrite: true,
    });
    assert.equal(hasAgentTokenScope(withScopes(['full'])), true);
    assert.equal(hasAgentTokenScope(withScopes(['agent:read'])), true);
    assert.equal(hasAgentTokenScope(withScopes(['agent:propose'])), true);
    assert.equal(hasAgentTokenScope(withScopes(['agent:apply'])), true);
    assert.equal(hasAgentTokenScope(withScopes(['widget:rw'])), false);
    assert.equal(hasAgentTokenScope(withScopes(['agent:evil' as never])), false);
    assert.equal(hasAgentTokenScope(withScopes(['agent:read:extra' as never])), false);

    const forged = createUserApiToken(db, {
      userId: user.id,
      name: 'forged-agent-prefix-scope',
      scopes: ['agent:evil' as never],
      allowDirectWrite: true,
    });
    const { app } = createApiApp({ db });
    const res = await app.request('http://127.0.0.1/api/agent/status', {
      headers: bearer(forged.plainToken),
    });
    assert.equal(res.status, 403);
  } finally {
    db.close();
  }
});

test('Access boundaries: C1 followup/ledger/review reject unauthorized access with zero writes', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'c1-bound-owner', password: 'synthetic-pass-scope-exact', role: 'super_admin' });
  const outsider = createUser(db, { username: 'c1-bound-outsider', password: 'synthetic-pass-scope-exact', role: 'member' });
  const guest = createUser(db, { username: 'c1-bound-guest', password: 'synthetic-pass-scope-exact', role: 'guest' });
  const outsiderTok = createUserApiToken(db, { userId: outsider.id, name: 'c1-outsider', scopes: ['full'], allowDirectWrite: true });
  const guestTok = createUserApiToken(db, { userId: guest.id, name: 'c1-guest', scopes: ['full'], allowDirectWrite: true });
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, version, created_at, updated_at)
     VALUES ('prj_c1_bound', ?, 'C1越权私密项目', 'private', 'normal', 1, ?, ?)`
  ).run(owner.id, now, now);
  db.prepare(
    `INSERT INTO tasks (id, owner_id, project_id, title, status, waiting_for, wait_contact, wait_contact_role, version, created_at, updated_at)
     VALUES ('tsk_c1_bound', ?, 'prj_c1_bound', 'C1越权等待事项', 'waiting', 'C1机密等待内容', 'C1机密联系人', 'client', 1, ?, ?)`
  ).run(owner.id, now, now);
  const bridge = new RelayBridge({ ownerUserId: owner.id, onlineWindowMs: 5_000 });
  const inst = 'inst_c1_bound_0001';
  const { app } = createApiApp({
    db,
    edition: 'enterprise',
    relayBridge: bridge,
    localAgentDeployment: { mode: 'disabled', allowLoopbackHttp: false, allowCli: false },
  });
  try {
    bridge.updateCatalog({
      protocolVersion: '1.1',
      headerInstanceId: inst,
      instanceId: inst,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
      defaultModel: 'model-1',
      models: [{ id: 'model-1', label: 'M1' }],
      agent: { name: 'Alpha', driver: 'test', instanceId: inst },
    });
    const tables = ['projects', 'tasks', 'notes', 'events', 'chat_messages', 'inbox_suggestions', 'change_batches'];
    const snapshot = () => tables.map((t) => (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c);
    const before = snapshot();

    const followup = await app.request('http://127.0.0.1/api/followups/tsk_c1_bound/draft', {
      method: 'POST',
      headers: jsonHeaders(outsiderTok.plainToken),
      body: '{}',
    });
    assert.equal(followup.status, 404);
    assert.deepEqual(await followup.json(), { ok: false, code: 'not_found', error: '等待事项不存在或无权访问' });

    const review = await app.request('http://127.0.0.1/api/workspace/review-generate', {
      method: 'POST',
      headers: jsonHeaders(guestTok.plainToken),
      body: JSON.stringify({ mode: 'weekly', startYmd: '2026-12-21', endYmd: '2026-12-27' }),
    });
    assert.equal(review.status, 403);
    assert.deepEqual(await review.json(), { ok: false, code: 'forbidden', error: 'Review permission denied' });

    const ledger = await app.request('http://127.0.0.1/api/review/effort-ledger/advice', {
      method: 'POST',
      headers: jsonHeaders(guestTok.plainToken),
      body: JSON.stringify({ period: 'week', date: '2026-12-28' }),
    });
    assert.equal(ledger.status, 200);
    const ledgerText = await ledger.text();
    assert.equal((JSON.parse(ledgerText) as { source: string }).source, 'deterministic');
    assert.equal(ledgerText.includes('C1越权') || ledgerText.includes('C1机密'), false);

    assert.equal(await bridge.take(0, undefined, inst), null, 'unauthorized/guest calls must not dispatch AI');
    assert.deepEqual(snapshot(), before, 'unauthorized access must not write');
  } finally {
    await bridge.close();
    db.close();
  }
});
