import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Actor } from '@workbench/shared';
import { createApiApp, createRelayInternalApp } from '../src/app.js';
import { RelayBridge } from '../src/ai/relay-bridge.js';
import { openDatabase } from '../src/db/client.js';

const V3_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function superAdminActor(): Actor {
  return {
    userId: 'usr_phase0_super',
    username: 'phase0',
    displayName: 'Phase 0',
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

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('failed to allocate ephemeral port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

test('Phase 0: RelayBridge.ask emits identical camelCase + snake_case capability/model/reasoning fields across all modes', async () => {
  const actor = superAdminActor();
  const cases: Array<{
    capability: 'restricted' | 'work_assist' | 'learning_generate';
    tools: 0 | 1;
    skipMemory: boolean;
  }> = [
    { capability: 'restricted', tools: 0, skipMemory: true },
    { capability: 'work_assist', tools: 1, skipMemory: false },
    { capability: 'learning_generate', tools: 1, skipMemory: false },
  ];

  for (const c of cases) {
    const bridge = new RelayBridge({ defaultTimeoutMs: 5_000 });
    try {
      const askPromise = bridge.ask({
        actor,
        scopeId: `phase0-${c.capability}`,
        requestedCapability: c.capability,
        model: 'mock/model-a',
        reasoning: 'high',
        messages: [{ role: 'user', content: `phase0 ${c.capability}` }],
      });
      const task = await bridge.take(0);
      assert.ok(task, `expected task for ${c.capability}`);
      assert.equal(task.capabilityMode, c.capability);
      assert.equal(task.wbCapability, c.capability);
      assert.equal(task.wb_capability, c.capability);
      assert.equal(task.tools, c.tools);
      assert.equal(task.skipMemory, c.skipMemory);
      assert.equal(task.wbModel, 'mock/model-a');
      assert.equal(task.wb_model, 'mock/model-a');
      assert.equal(task.wbReasoning, 'high');
      assert.equal(task.wb_reasoning, 'high');
      bridge.reply({ id: task.id, session: task.session, text: `ok-${c.capability}` });
      assert.equal(await askPromise, `ok-${c.capability}`);
    } finally {
      bridge.close();
    }
  }

  // When model/reasoning are not provided, both camelCase and snake_case keys must be omitted.
  const bridge = new RelayBridge({ defaultTimeoutMs: 5_000 });
  try {
    const askPromise = bridge.ask({
      actor,
      scopeId: 'phase0-omitted',
      requestedCapability: 'restricted',
      messages: [{ role: 'user', content: 'no optional fields' }],
    });
    const task = await bridge.take(0);
    assert.ok(task);
    assert.equal(task.wbCapability, 'restricted');
    assert.equal(task.wb_capability, 'restricted');
    assert.equal(Object.prototype.hasOwnProperty.call(task, 'wbModel'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(task, 'wb_model'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(task, 'wbReasoning'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(task, 'wb_reasoning'), false);
    bridge.reply({ id: task.id, session: task.session, text: 'ok' });
    assert.equal(await askPromise, 'ok');
  } finally {
    bridge.close();
  }
});

test('Phase 0: createRelayInternalApp mounts root endpoints with constant-time Bearer guard and dual-field dispatch', async () => {
  const token = 'phase0-internal-agent-token';
  const bridge = new RelayBridge({ defaultTimeoutMs: 5_000 });
  const relayApp = createRelayInternalApp({ relayBridge: bridge, agentToken: token });

  try {
    // Missing / wrong / prefix token rejected with 401 across root-mounted endpoints.
    const noTokenStatus = await relayApp.request('http://127.0.0.1/status');
    assert.equal(noTokenStatus.status, 401);
    const wrongTokenStatus = await relayApp.request('http://127.0.0.1/status', {
      headers: bearer('wrong-token'),
    });
    assert.equal(wrongTokenStatus.status, 401);
    const prefixTokenStatus = await relayApp.request('http://127.0.0.1/status', {
      headers: bearer(`${token}-extra`),
    });
    assert.equal(prefixTokenStatus.status, 401);

    const noTokenCatalog = await relayApp.request('http://127.0.0.1/catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models: [] }),
    });
    assert.equal(noTokenCatalog.status, 401);
    const noTokenTake = await relayApp.request('http://127.0.0.1/take?waitMs=0', {
      method: 'POST',
    });
    assert.equal(noTokenTake.status, 401);
    const noTokenReply = await relayApp.request('http://127.0.0.1/reply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'x', session: 'a'.repeat(64), text: 'x' }),
    });
    assert.equal(noTokenReply.status, 401);

    // Valid token: /status 200 with security headers.
    const statusRes = await relayApp.request('http://127.0.0.1/status', {
      headers: bearer(token),
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(statusRes.headers.get('x-frame-options'), 'DENY');
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      online: boolean;
      connectedAgent: unknown;
      catalog: { models: Array<{ id: string }> };
    };
    assert.equal(statusBody.ok, true);

    // Valid token: /catalog updates connectedAgent + catalog.
    const catalogRes = await relayApp.request('http://127.0.0.1/catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(token) },
      body: JSON.stringify({
        defaultModel: 'mock/phase0-model',
        models: [
          { id: 'mock/phase0-model', label: 'Phase 0 Mock', group: 'Mock', tags: ['test'] },
        ],
        agent: { name: 'Hermes Agent', driver: 'hermes', version: '1.0.0', host: 'phase0-host' },
      }),
    });
    assert.equal(catalogRes.status, 200);
    const catalogBody = (await catalogRes.json()) as {
      ok: boolean;
      defaultModel: string;
      models: Array<{ id: string }>;
      agent: { name: string; driver: string; host?: string };
    };
    assert.equal(catalogBody.ok, true);
    assert.equal(catalogBody.defaultModel, 'mock/phase0-model');
    assert.equal(catalogBody.models[0]?.id, 'mock/phase0-model');
    assert.equal(catalogBody.agent.name, 'Hermes Agent');
    assert.equal(catalogBody.agent.driver, 'hermes');
    assert.equal(bridge.getConnectedAgent()?.name, 'Hermes Agent');
    assert.equal(bridge.getCatalog().models[0]?.id, 'mock/phase0-model');

    // Valid token: empty /take returns 204.
    const emptyTake = await relayApp.request('http://127.0.0.1/take?waitMs=0', {
      method: 'POST',
      headers: bearer(token),
    });
    assert.equal(emptyTake.status, 204);

    // Dual-field task delivery and reply via root endpoints.
    const askPromise = bridge.ask({
      actor: superAdminActor(),
      scopeId: 'phase0-internal',
      requestedCapability: 'work_assist',
      model: 'mock/phase0-model',
      reasoning: 'medium',
      messages: [{ role: 'user', content: 'internal relay dual field check' }],
    });

    const takeRes = await relayApp.request('http://127.0.0.1/take?waitMs=0', {
      method: 'POST',
      headers: bearer(token),
    });
    assert.equal(takeRes.status, 200);
    const task = (await takeRes.json()) as Record<string, unknown>;
    assert.equal(task.capabilityMode, 'work_assist');
    assert.equal(task.wbCapability, 'work_assist');
    assert.equal(task.wb_capability, 'work_assist');
    assert.equal(task.wbModel, 'mock/phase0-model');
    assert.equal(task.wb_model, 'mock/phase0-model');
    assert.equal(task.wbReasoning, 'medium');
    assert.equal(task.wb_reasoning, 'medium');
    assert.equal(task.tools, 1);
    assert.equal(task.skipMemory, false);

    const replyWrongToken = await relayApp.request('http://127.0.0.1/reply', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer('wrong-token') },
      body: JSON.stringify({ id: task.id, session: task.session, text: 'nope' }),
    });
    assert.equal(replyWrongToken.status, 401);

    const replyRes = await relayApp.request('http://127.0.0.1/reply', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(token) },
      body: JSON.stringify({ id: task.id, session: task.session, text: 'internal ok' }),
    });
    assert.equal(replyRes.status, 200);
    assert.deepEqual(await replyRes.json(), { ok: true });
    assert.equal(await askPromise, 'internal ok');
  } finally {
    bridge.close();
  }
});

test('Phase 0: mountRelayOnMainApp=false physically isolates /api/relay/* while default keeps it working', async () => {
  const token = 'phase0-main-app-token';
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const isolated = createApiApp({
      db,
      relayAgentToken: token,
      mountRelayOnMainApp: false,
    });

    const status404 = await isolated.app.request('http://127.0.0.1/api/relay/status', {
      headers: bearer(token),
    });
    assert.equal(status404.status, 404);
    const catalog404 = await isolated.app.request('http://127.0.0.1/api/relay/catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(token) },
      body: JSON.stringify({ models: [] }),
    });
    assert.equal(catalog404.status, 404);
    const take404 = await isolated.app.request('http://127.0.0.1/api/relay/take?waitMs=0', {
      method: 'POST',
      headers: bearer(token),
    });
    assert.equal(take404.status, 404);
    const reply404 = await isolated.app.request('http://127.0.0.1/api/relay/reply', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(token) },
      body: JSON.stringify({ id: 'x', session: 'a'.repeat(64), text: 'x' }),
    });
    assert.equal(reply404.status, 404);

    const legacy = createApiApp({ db, relayAgentToken: token });

    // Default mount still requires Bearer token.
    const legacyNoToken = await legacy.app.request('http://127.0.0.1/api/relay/status');
    assert.equal(legacyNoToken.status, 401);
    const legacyStatus = await legacy.app.request('http://127.0.0.1/api/relay/status', {
      headers: bearer(token),
    });
    assert.equal(legacyStatus.status, 200);
    const legacyCatalog = await legacy.app.request('http://127.0.0.1/api/relay/catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(token) },
      body: JSON.stringify({
        defaultModel: 'legacy/model',
        models: [{ id: 'legacy/model', label: 'Legacy Model' }],
      }),
    });
    assert.equal(legacyCatalog.status, 200);
    const legacyTake = await legacy.app.request('http://127.0.0.1/api/relay/take?waitMs=0', {
      method: 'POST',
      headers: bearer(token),
    });
    assert.equal(legacyTake.status, 204);

    legacy.relayBridge.close();
    isolated.relayBridge.close();
  } finally {
    db.close();
  }
});

test('Phase 0: dual-port process starts Web + internal relay on separate ports and shuts down cleanly on SIGTERM', async () => {
  const webPort = await getFreePort();
  const relayPort = await getFreePort();
  assert.notEqual(webPort, relayPort);
  const token = 'phase0-process-token';
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v3-phase0-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/index.ts'], {
    cwd: V3_ROOT,
    env: {
      ...process.env,
      WB_HOST: '127.0.0.1',
      WB_PORT: String(webPort),
      WB_RELAY_HOST: '127.0.0.1',
      WB_RELAY_PORT: String(relayPort),
      WB_RELAY_AGENT_TOKEN: token,
      WB_DB_PATH: join(tmpDir, 'workbench-v3.sqlite'),
      WB_NEWS_DELIVERY: 'disabled',
      WB_DISABLE_PATROL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let exited = false;
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
    }
  );

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        finish(
          new Error(
            `servers did not start in time\nstdout:\n${stdout}\nstderr:\n${stderr}`
          )
        );
      }, 20_000);
      const check = () => {
        if (
          stdout.includes('[workbench-v3-api] listening') &&
          stdout.includes('[workbench-v3-relay] listening')
        ) {
          finish();
        }
      };
      child.stdout.on('data', check);
      child.once('exit', (code, signal) => {
        finish(
          new Error(
            `server exited early code=${code} signal=${signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`
          )
        );
      });
      check();
    });

    const healthRes = await fetch(`http://127.0.0.1:${webPort}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as { ok: boolean };
    assert.equal(healthBody.ok, true);

    // Cloud/non-standalone dual-port web server must NOT expose /api/internal/shutdown.
    const internalShutdown404 = await fetch(
      `http://127.0.0.1:${webPort}/api/internal/shutdown`,
      { method: 'POST' }
    );
    assert.equal(internalShutdown404.status, 404);

    // Web port must NOT expose relay routes in dual-port mode.
    const webRelayTake = await fetch(
      `http://127.0.0.1:${webPort}/api/relay/take?waitMs=0`,
      { method: 'POST' }
    );
    assert.equal(webRelayTake.status, 404);

    // Relay port enforces Bearer token.
    const relayNoToken = await fetch(
      `http://127.0.0.1:${relayPort}/take?waitMs=0`,
      { method: 'POST' }
    );
    assert.equal(relayNoToken.status, 401);

    const relayCatalog = await fetch(`http://127.0.0.1:${relayPort}/catalog`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(token) },
      body: JSON.stringify({
        defaultModel: 'process/model',
        models: [{ id: 'process/model', label: 'Process Model' }],
        agent: { name: 'Hermes Agent', driver: 'hermes', version: '1.0.0', host: 'process-host' },
      }),
    });
    assert.equal(relayCatalog.status, 200);

    const relayTakeEmpty = await fetch(
      `http://127.0.0.1:${relayPort}/take?waitMs=0`,
      { method: 'POST', headers: bearer(token) }
    );
    assert.equal(relayTakeEmpty.status, 204);

    const startedAt = Date.now();
    if (process.platform === 'win32') {
      // Windows has no POSIX SIGTERM; verify the dual-port child recycles promptly.
      child.kill();
      const exitResult = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`child shutdown timeout\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
            3_000
          )
        ),
      ]);
      assert.ok(exitResult.code !== null || exitResult.signal !== null);
      assert.ok(Date.now() - startedAt < 3_000);
    } else {
      child.kill('SIGTERM');
      const exitResult = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`SIGTERM shutdown timeout\nstdout:\n${stdout}\nstderr:\n${stderr}`)), 3_000)
        ),
      ]);
      assert.equal(exitResult.code, 0);
      assert.equal(exitResult.signal, null);
      assert.ok(Date.now() - startedAt < 3_000);
    }
  } finally {
    if (!exited) {
      child.kill('SIGKILL');
      await exitPromise.catch(() => undefined);
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
