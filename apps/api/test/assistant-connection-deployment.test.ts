import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiApp } from '../src/app.js';
import {
  createSession,
  createUser,
  createUserApiToken,
  persistStandaloneOwnerBinding,
  resolveSessionActor,
} from '../src/auth/service.js';
import {
  LocalAgentBridge,
  resolveDefaultLocalAgentDeploymentPolicy,
} from '../src/ai/local-agent-bridge.js';
import { RelayBridge } from '../src/ai/relay-bridge.js';
import { openDatabase } from '../src/db/client.js';
import { SseHub } from '../src/sse/hub.js';

const makeSecret = (label: string) => `${label}-${randomBytes(12).toString('hex')}`;

async function startMockOpenAiServer() {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-local-model' }] }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-mock-1',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: '已收到你的试问，本机右侧助手通道已连通。',
              },
              finish_reason: 'stop',
            },
          ],
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind mock OpenAI server');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Cloud-relay deployment exposes localBridgeAllowed=false and keeps right-sidebar offline even with active Skill/CLI PAT', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const password = makeSecret('pw');
  try {
    const owner = createUser(db, { username: 'cloudowner', password, role: 'super_admin' });
    const session = createSession(db, owner.id);
    assert.ok(session);
    const pat = createUserApiToken(db, {
      userId: owner.id,
      name: 'skill-cli-pat',
      scopes: ['agent:propose'],
      allowDirectWrite: false,
    });

    const { app, relayBridge } = createApiApp({
      db,
      standaloneDesktop: false,
    });
    const cookieHeader = `wb_session=${session.sessionId}`;

    try {
      const agentStatusRes = await app.request('http://127.0.0.1/api/agent/status', {
        headers: { authorization: `Bearer ${pat.plainToken}` },
      });
      assert.equal(agentStatusRes.status, 200, 'Skill/CLI PAT should reach /api/agent/status');

      const [bootRes, modelsRes, settingsAiRes] = await Promise.all([
        app.request('http://127.0.0.1/api/bootstrap', { headers: { cookie: cookieHeader } }),
        app.request('http://127.0.0.1/api/ai/models', { headers: { cookie: cookieHeader } }),
        app.request('http://127.0.0.1/api/settings/ai', { headers: { cookie: cookieHeader } }),
      ]);

      assert.equal(bootRes.status, 200);
      assert.equal(modelsRes.status, 200);
      assert.equal(settingsAiRes.status, 200);

      const bootJson = (await bootRes.json()) as any;
      const modelsJson = (await modelsRes.json()) as any;
      const settingsAiJson = (await settingsAiRes.json()) as any;

      assert.equal(bootJson.aiStatus.deploymentMode, 'cloud-relay');
      assert.equal(bootJson.aiStatus.localBridgeAllowed, false);
      assert.equal(bootJson.aiStatus.localCliAllowed, false);
      assert.equal(bootJson.aiStatus.online, false);

      assert.equal(modelsJson.deploymentMode, 'cloud-relay');
      assert.equal(modelsJson.localBridgeAllowed, false);
      assert.equal(modelsJson.localCliAllowed, false);
      assert.equal(modelsJson.online, false);
      assert.equal(modelsJson.localVerified, false);

      assert.equal(settingsAiJson.deploymentMode, 'cloud-relay');
      assert.equal(settingsAiJson.localBridgeAllowed, false);
      assert.equal(settingsAiJson.localCliAllowed, false);
      assert.equal(settingsAiJson.online, false);
    } finally {
      relayBridge.close();
    }
  } finally {
    db.close();
  }
});

test('Standalone deployment: save -> test -> online=true -> real /api/ai/jobs reply, and config change resets localVerified', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const password = makeSecret('pw');
  const mockAi = await startMockOpenAiServer();

  try {
    const owner = createUser(db, { username: 'localowner', password, role: 'super_admin' });
    persistStandaloneOwnerBinding(db, owner.id);
    const session = createSession(db, owner.id, 'workbench-desktop', undefined, true);
    assert.ok(session);
    const sseHub = new SseHub();

    const { app, relayBridge } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      sseHub,
    });
    const cookieHeader = `wb_session=${session.sessionId}`;

    try {
      const initialModels = (await (
        await app.request('http://127.0.0.1/api/ai/models', { headers: { cookie: cookieHeader } })
      ).json()) as any;
      assert.equal(initialModels.deploymentMode, 'standalone');
      assert.equal(initialModels.localBridgeAllowed, true);
      assert.equal(initialModels.localCliAllowed, true);
      assert.equal(initialModels.online, false);
      assert.equal(initialModels.localVerified, false);

      // 1. Save draft first (the fixed order in SettingsView)
      const saveRes = await app.request('http://127.0.0.1/api/actions/user.settings.update', {
        method: 'POST',
        headers: { cookie: cookieHeader, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          payload: {
            key: 'local_agent_config',
            value: {
              mode: 'openai_compat',
              name: 'Mock Local Gateway',
              endpoint: mockAi.baseUrl,
              model: 'mock-local-model',
            },
          },
        }),
      });
      assert.equal(saveRes.status, 200);

      const pendingModels = (await (
        await app.request('http://127.0.0.1/api/ai/models', { headers: { cookie: cookieHeader } })
      ).json()) as any;
      assert.equal(pendingModels.configured, true);
      assert.equal(pendingModels.source, 'local');
      assert.equal(pendingModels.localVerified, false);
      assert.equal(pendingModels.online, false);

      // 2. Test connection
      const channelEvents: Array<Record<string, unknown>> = [];
      const unsubscribeChannel = sseHub.subscribe(owner.id, (ev: Record<string, unknown>) => {
        if (ev.type === 'ai.channel_status') channelEvents.push(ev);
      });
      const testRes = await app.request('http://127.0.0.1/api/settings/local-agent/test', {
        method: 'POST',
        headers: { cookie: cookieHeader, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'openai_compat',
          name: 'Mock Local Gateway',
          endpoint: mockAi.baseUrl,
          model: 'mock-local-model',
        }),
      });
      const testJson = (await testRes.json()) as any;
      assert.equal(testRes.status, 200, JSON.stringify(testJson));
      assert.equal(testJson.ok, true);
      assert.ok(
        channelEvents.some((ev) => ev.source === 'local' && ev.online === true),
        'local bridge test success must broadcast ai.channel_status SSE'
      );
      unsubscribeChannel();

      // 3. Re-read real status
      const [onlineModelsRes, onlineBootRes] = await Promise.all([
        app.request('http://127.0.0.1/api/ai/models', { headers: { cookie: cookieHeader } }),
        app.request('http://127.0.0.1/api/bootstrap', { headers: { cookie: cookieHeader } }),
      ]);
      const onlineModels = (await onlineModelsRes.json()) as any;
      const onlineBoot = (await onlineBootRes.json()) as any;
      assert.equal(onlineModels.online, true);
      assert.equal(onlineModels.localVerified, true);
      assert.equal(onlineModels.source, 'local');
      assert.equal(onlineBoot.aiStatus.online, true);
      assert.equal(onlineBoot.aiStatus.localVerified, true);

      // 4. Send a real right-sidebar question and poll to completion
      const jobRes = await app.request('http://127.0.0.1/api/ai/jobs', {
        method: 'POST',
        headers: { cookie: cookieHeader, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: '今天有哪些重点任务或待跟进事项？',
          history: [],
        }),
      });
      assert.equal(jobRes.status, 202);
      const jobCreated = (await jobRes.json()) as any;
      assert.ok(jobCreated.jobId);

      let completed: any = null;
      for (let i = 0; i < 40; i++) {
        const pollRes = await app.request(`http://127.0.0.1/api/ai/jobs/${jobCreated.jobId}`, {
          headers: { cookie: cookieHeader },
        });
        const pollJson = (await pollRes.json()) as any;
        const job = pollJson.job ?? pollJson;
        if (job?.status === 'completed' || job?.status === 'succeeded' || job?.status === 'failed') {
          completed = job;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(
        completed?.status === 'completed' || completed?.status === 'succeeded',
        `Expected completed/succeeded, got ${JSON.stringify(completed)}`
      );
      assert.match(completed?.result?.reply ?? '', /本机右侧助手通道已连通/);

      // 5. Modifying endpoint after verification clears localVerified -> offline until re-verified
      const mutateRes = await app.request('http://127.0.0.1/api/actions/user.settings.update', {
        method: 'POST',
        headers: { cookie: cookieHeader, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          payload: {
            key: 'local_agent_config',
            value: {
              mode: 'openai_compat',
              name: 'Mock Local Gateway',
              endpoint: `${mockAi.baseUrl}/changed`,
              model: 'mock-local-model',
            },
          },
        }),
      });
      assert.equal(mutateRes.status, 200);
      const afterMutateModels = (await (
        await app.request('http://127.0.0.1/api/ai/models', { headers: { cookie: cookieHeader } })
      ).json()) as any;
      assert.equal(afterMutateModels.localVerified, false);
      assert.equal(afterMutateModels.online, false);
    } finally {
      relayBridge.close();
    }
  } finally {
    await mockAi.close();
    db.close();
  }
});

test('Standalone local bridge persists CLI approval and verification across restart, ignores 15-minute expiry, and stores no plaintext secret', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-local-persist-'));
  const dbPath = join(dir, 'v3.sqlite');
  const mockAi = await startMockOpenAiServer();
  const localSecret = makeSecret('local-gateway-token');
  try {
    let db = openDatabase(dbPath, { initSchema: true });
    const owner = createUser(db, {
      username: 'persist-owner',
      password: makeSecret('pw'),
      role: 'super_admin',
    });
    persistStandaloneOwnerBinding(db, owner.id);
    const session = createSession(db, owner.id, 'workbench-desktop', undefined, true);
    const resolved = resolveSessionActor(db, session.sessionId);
    assert.ok(resolved);
    const desktopActor = resolved.actor;
    const policy = resolveDefaultLocalAgentDeploymentPolicy({
      standaloneDesktop: true,
      bindHost: '127.0.0.1',
      env: {},
    });
    const wrapperBin = join(dir, process.platform === 'win32' ? 'approved-cli.cmd' : 'approved-cli.sh');
    writeFileSync(wrapperBin, '');
    if (process.platform !== 'win32') chmodSync(wrapperBin, 0o700);
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'local_agent_config', ?, ?)`
    ).run(
      owner.id,
      JSON.stringify({
        mode: 'openai_compat',
        name: 'Persist Gateway',
        endpoint: mockAi.baseUrl,
        model: 'mock-local-model',
        localToken: localSecret,
        cliBin: '',
      }),
      new Date().toISOString()
    );

    const bridge1 = new LocalAgentBridge(db, policy);
    bridge1.approveCliDriver({
      driverId: 'cli_claude',
      executablePath: wrapperBin,
      displayName: 'Safe Persist',
    });
    const tested = await bridge1.testConnection(undefined, owner.id, desktopActor);
    assert.equal(tested.ok, true);
    assert.equal(bridge1.isVerifiedForActor(desktopActor), true);
    const storedRows = db
      .prepare('SELECT setting_key, value_json FROM app_settings')
      .all() as Array<{ setting_key: string; value_json: string }>;
    const storedText = JSON.stringify(storedRows);
    assert.equal(storedText.includes(localSecret), false, 'app_settings must never store plaintext tokens');
    assert.equal(storedText.includes('localToken'), false);
    assert.ok(storedRows.some((row) => row.setting_key === 'local_agent_cli_approvals'));
    assert.ok(storedRows.some((row) => row.setting_key === 'local_agent_verification_state'));
    db.close();

    db = openDatabase(dbPath, { initSchema: true });
    const bridge2 = new LocalAgentBridge(db, policy);
    assert.equal(bridge2.hasApprovedCli('cli_claude'), true, 'approved CLI path must survive restart');
    assert.equal(bridge2.getApprovedCliDisplayName('cli_claude'), 'Safe Persist');
    assert.equal(bridge2.isVerifiedForActor(desktopActor), true, 'verification state must survive restart');
    const realNow = Date.now;
    Date.now = () => realNow() + 16 * 60_000;
    try {
      assert.equal(bridge2.isVerifiedForActor(desktopActor), true, 'standalone verification must not expire after 15 minutes');
      assert.equal(bridge2.getResolvedSnapshot(desktopActor).verified, true);
    } finally {
      Date.now = realNow;
    }
    db.close();
  } finally {
    await mockAi.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Standalone local bridge drops verification when approved CLI is uninstalled across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-local-persist--uninstall'));
  const dbPath = join(dir, 'v3.sqlite');
  const isWin = process.platform === 'win32';
  const cliBin = join(dir, isWin ? 'approved-cli.cmd' : 'approved-cli.sh');
  writeFileSync(cliBin, isWin ? '@echo OK\r\n' : '#!/bin/sh\ncat >/dev/null\nprintf OK\n');
  if (!isWin) chmodSync(cliBin, 0o700);
  try {
    let db = openDatabase(dbPath, { initSchema: true });
    const owner = createUser(db, { username: 'uninstall-owner', password: makeSecret('pw'), role: 'super_admin' });
    persistStandaloneOwnerBinding(db, owner.id);
    const session = createSession(db, owner.id, 'workbench-desktop', undefined, true);
    const resolved = session ? resolveSessionActor(db, session.sessionId) : null;
    assert.ok(session && resolved);
    db.prepare(`INSERT INTO user_settings (user_id, setting_key, value_json, updated_at) VALUES (?, 'local_agent_config', ?, ?)`)
      .run(owner.id, JSON.stringify({ mode: 'cli_claude', name: 'Temp CLI', endpoint: '', model: '', localToken: '', cliBin: '' }), new Date().toISOString());
    const bridge1 = new LocalAgentBridge(db, resolveDefaultLocalAgentDeploymentPolicy({ standaloneDesktop: true, bindHost: '127.0.0.1', env: {} }));
    bridge1.approveCliDriver({ driverId: 'cli_claude', executablePath: cliBin, displayName: 'Temp CLI' });
    const tested = await bridge1.testConnection(undefined, owner.id, resolved.actor);
    assert.equal(tested.ok, true, tested.error);
    assert.equal(bridge1.isVerifiedForActor(resolved.actor), true);
    db.close();
    unlinkSync(cliBin);
    db = openDatabase(dbPath, { initSchema: true });
    const { app, relayBridge } = createApiApp({ db, bindHost: '127.0.0.1', standaloneDesktop: true });
    try {
      const modelsRes = await app.request('http://127.0.0.1/api/ai/models', { headers: { cookie: `wb_session=${session.sessionId}` } });
      const models = (await modelsRes.json()) as any;
      assert.deepEqual([models.online, models.localVerified, models.configured], [false, false, false]);
    } finally {
      relayBridge.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cloud and disabled deployments reject local bridge and never persist standalone CLI approvals', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const owner = createUser(db, {
      username: 'cloud-local-owner',
      password: makeSecret('pw'),
      role: 'super_admin',
    });
    const fullTok = createUserApiToken(db, {
      userId: owner.id,
      name: 'cloud-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const cloud = createApiApp({ db, standaloneDesktop: false });
    try {
      const testRes = await cloud.app.request('http://127.0.0.1/api/settings/local-agent/test', {
        method: 'POST',
        headers: { authorization: `Bearer ${fullTok.plainToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(testRes.status, 403);
      const pathRes = await cloud.app.request('http://127.0.0.1/api/internal/local-agent-path', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'approve', driverId: 'cli_claude', executablePath: '/tmp/nope' }),
      });
      assert.equal(pathRes.status, 404);
    } finally {
      await cloud.relayBridge.close();
    }

    const disabledBridge = new LocalAgentBridge(db, { mode: 'disabled' });
    disabledBridge.approveCliDriver({
      driverId: 'cli_claude',
      executablePath: '/tmp/nope',
      displayName: 'No Persist',
    });
    const disabledRestart = new LocalAgentBridge(db, { mode: 'disabled' });
    assert.equal(disabledRestart.hasApprovedCli('cli_claude'), false);

    const cloudFixedPolicy = {
      mode: 'cloud-fixed' as const,
      ownerUserId: owner.id,
      fixedEndpoint: 'https://gateway.example.test/v1',
      allowedOutboundHosts: ['gateway.example.test'],
      allowLoopbackHttp: false,
    };
    const cloudFixedBridge = new LocalAgentBridge(db, cloudFixedPolicy);
    cloudFixedBridge.approveCliDriver({
      driverId: 'cli_claude',
      executablePath: '/tmp/nope',
      displayName: 'Cloud No Persist',
    });
    const cloudFixedRestart = new LocalAgentBridge(db, cloudFixedPolicy);
    assert.equal(cloudFixedRestart.hasApprovedCli('cli_claude'), false);
    const rows = db.prepare('SELECT * FROM app_settings').all();
    assert.equal(rows.length, 0, 'non-standalone deployments must not persist approvals or verification');
  } finally {
    db.close();
  }
});

test('Relay offline-to-online broadcasts lightweight ai.channel_status SSE to owner and settings mutations carry settingKey', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  let nowMs = 1_000_000;
  const owner = createUser(db, {
    username: 'relay-sse-owner',
    password: makeSecret('pw'),
    role: 'super_admin',
  });
  const other = createUser(db, {
    username: 'relay-sse-other',
    password: makeSecret('pw'),
    role: 'member',
  });
  const sseHub = new SseHub();
  const relayBridge = new RelayBridge({
    ownerUserId: owner.id,
    onlineWindowMs: 5_000,
    now: () => nowMs,
  });
  const { app, actionEngine } = createApiApp({
    db,
    sseHub,
    relayBridge,
    localAgentDeployment: {
      mode: 'standalone',
      ownerUserId: owner.id,
      allowLoopbackHttp: true,
      allowCli: false,
    },
  });
  const ownerEvents: Array<Record<string, unknown>> = [];
  const otherEvents: Array<Record<string, unknown>> = [];
  const unsubOwner = sseHub.subscribe(owner.id, (ev: Record<string, unknown>) => ownerEvents.push(ev));
  const unsubOther = sseHub.subscribe(other.id, (ev: Record<string, unknown>) => otherEvents.push(ev));
  try {
    relayBridge.updateCatalog({
      defaultModel: 'm1',
      models: [{ id: 'm1', label: 'M1' }],
      agent: { name: 'Worker', driver: 'fixture' },
    });
    const first = ownerEvents.find((ev) => ev.type === 'ai.channel_status');
    assert.ok(first, 'catalog first online must broadcast ai.channel_status');
    assert.equal(first?.source, 'remote');
    assert.equal(first?.online, true);
    assert.equal(first?.reason, 'catalog');
    assert.equal(otherEvents.filter((ev) => ev.type === 'ai.channel_status').length, 0);

    relayBridge.updateCatalog({
      defaultModel: 'm2',
      models: [{ id: 'm2', label: 'M2' }],
      agent: { name: 'Worker', driver: 'fixture' },
    });
    assert.equal(
      ownerEvents.filter((ev) => ev.type === 'ai.channel_status').length,
      1,
      'staying online must not emit duplicate transition events'
    );

    nowMs += 10_000;
    assert.equal(relayBridge.isRemoteOnline(), false);
    await relayBridge.take(0);
    const statusEvents = ownerEvents.filter((ev) => ev.type === 'ai.channel_status');
    assert.equal(statusEvents.length, 2);
    assert.equal(statusEvents[1]?.reason, 'take');

    const desktopSession = createSession(db, owner.id, 'workbench-desktop', undefined, true);
    const resolved = resolveSessionActor(db, desktopSession.sessionId);
    assert.ok(resolved);
    actionEngine.execute({
      actionName: 'user.settings.update',
      actor: resolved.actor,
      via: 'web',
      payload: { key: 'local_agent_config', value: { mode: 'disabled' } },
    });
    const mutation = ownerEvents.find(
      (ev) => ev.type === 'mutation' && ev.actionName === 'user.settings.update'
    );
    assert.ok(mutation);
    assert.equal(mutation?.settingKey, 'local_agent_config');
    assert.equal(typeof mutation?.updatedAt, 'string');
  } finally {
    unsubOwner();
    unsubOther();
    await relayBridge.close();
    db.close();
  }
});
