import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { createApiApp } from '../src/app.js';
import {
  createSession,
  createUser,
  createUserApiToken,
  persistStandaloneOwnerBinding,
} from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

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

    const { app, relayBridge } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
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
