import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createApiApp } from '../src/app.js';
import {
  DEFAULT_LOCAL_AGENT_CONFIG,
  LocalAgentBridge,
  normalizeLocalAgentConfig,
  readLocalAgentConfig,
  toPublicLocalAgentConfig,
} from '../src/ai/local-agent-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

const STANDALONE_HEADER = 'x-workbench-standalone';
const CLI_FIXTURE = fileURLToPath(new URL('./fixtures/cli-fixture.mjs', import.meta.url));
const TEST_LOCAL_AGENT_POLICY = {
  mode: 'test' as const,
  allowLoopbackHttp: true,
  allowCli: true,
};

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function postAction(
  app: ReturnType<typeof createApiApp>['app'],
  token: string,
  actionName: string,
  payload: unknown
): Promise<{ status: number; body: Record<string, any>; rawText: string }> {
  const res = await app.request(`http://127.0.0.1/api/actions/${actionName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...bearer(token) },
    body: JSON.stringify({ via: 'web', payload }),
  });
  const rawText = await res.text();
  return { status: res.status, body: JSON.parse(rawText) as Record<string, any>, rawText };
}

test('Wave4 WP4.2: standalone desktop passwordless handshake (valid/invalid secret + non-loopback host)', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const secret = 'wave4-standalone-handshake-secret';
  const ownerPass = 'SYNTH-HANDSHAKE-PASS-7788';
  try {
    const { app } = createApiApp({
      db,
      standaloneDesktop: true,
      bindHost: '127.0.0.1',
      standaloneHandshakeSecret: secret,
    });

    // Mode endpoint reports standalone capability without passcode lock
    const modeRes = await app.request('http://127.0.0.1:18097/api/auth/mode');
    assert.equal(modeRes.status, 200);
    assert.deepEqual(await modeRes.json(), {
      ok: true,
      edition: 'personal',
      standaloneDesktop: true,
      standaloneLockEnabled: false,
    });

    // Missing / invalid handshake rejected
    const noHeader = await app.request('http://127.0.0.1:18097/api/auth/me');
    assert.equal(noHeader.status, 401);
    const wrongSecret = await app.request('http://127.0.0.1:18097/api/auth/me', {
      headers: { [STANDALONE_HEADER]: 'wrong-secret' },
    });
    assert.equal(wrongSecret.status, 401);

    // Valid handshake must NOT auto-provision an owner on an empty first-use DB
    const emptyMe = await app.request('http://127.0.0.1:18097/api/auth/me', {
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(emptyMe.status, 401);
    const emptyBootstrap = await app.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(emptyBootstrap.status, 409);
    assert.equal(((await emptyBootstrap.json()) as { code: string }).code, 'standalone_owner_uninitialized');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 0);

    // Approved manual first-use creates the owner, then passwordless handshake auto-authenticates it
    const firstUse = await app.request('http://127.0.0.1:18097/api/auth/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'desktop_owner', password: ownerPass, confirmPassword: ownerPass, via: 'manual' }),
    });
    assert.equal(firstUse.status, 201);
    const meOk = await app.request('http://127.0.0.1:18097/api/auth/me', {
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(meOk.status, 200);
    const meBody = (await meOk.json()) as {
      ok: boolean;
      actor: { username: string; role: string; authType: string };
    };
    assert.equal(meBody.ok, true);
    assert.equal(meBody.actor.username, 'desktop_owner');
    assert.equal(meBody.actor.role, 'super_admin');
    assert.equal(meBody.actor.authType, 'standalone');

    // Valid handshake bootstraps session cookie
    const okBootstrap = await app.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(okBootstrap.status, 200);
    const bootBody = (await okBootstrap.json()) as { ok: boolean; standalone: boolean };
    assert.equal(bootBody.ok, true);
    assert.equal(bootBody.standalone, true);
    assert.match(okBootstrap.headers.get('set-cookie') ?? '', /wb_session=/);

    // Invalid secret / non-loopback Host cannot acccess protected routes or bootstrap
    const nonLoopbackMe = await app.request('http://198.51.100.8:18097/api/auth/me', {
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(nonLoopbackMe.status, 401);
    const nonLoopbackBootstrap = await app.request(
      'http://198.51.100.8:18097/api/auth/standalone-bootstrap',
      {
        method: 'POST',
        headers: { [STANDALONE_HEADER]: secret },
      }
    );
    assert.equal(nonLoopbackBootstrap.status, 403);
    const invalidBootstrap = await app.request(
      'http://127.0.0.1:18097/api/auth/standalone-bootstrap',
      {
        method: 'POST',
        headers: { [STANDALONE_HEADER]: 'wrong-secret' },
      }
    );
    assert.equal(invalidBootstrap.status, 403);
  } finally {
    db.close();
  }
});

test('Wave4 WP4.2: standalone passcode lock blocks handshake, reports mode, keeps password login and local password change working', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const secret = 'wave4-lock-secret';
  const initialPassword = 'wave4-initial-pass-123';
  const nextPassword = 'wave4-next-pass-456';
  try {
    createUser(db, {
      username: 'admin',
      password: initialPassword,
      role: 'super_admin',
    });
    const { app } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      standaloneHandshakeSecret: secret,
    });

    // Enable passcode lock via dedicated /api/auth/standalone-lock endpoint
    const bootRes = await app.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(bootRes.status, 200);
    const bootCookie = (bootRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const bootCsrf = ((await bootRes.json()) as { csrfToken: string }).csrfToken;
    const enableRes = await app.request('http://127.0.0.1:18097/api/auth/standalone-lock', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [STANDALONE_HEADER]: secret,
        cookie: bootCookie,
        'x-csrf-token': bootCsrf,
      },
      body: JSON.stringify({
        action: 'enable',
        newPassword: initialPassword,
        confirmPassword: initialPassword,
      }),
    });
    assert.equal(enableRes.status, 200);
    const enableBody = (await enableRes.json()) as { enabled: boolean };
    assert.equal(enableBody.enabled, true);

    // Mode reports lock enabled
    const lockedModeRes = await app.request('http://127.0.0.1:18097/api/auth/mode');
    assert.equal(lockedModeRes.status, 200);
    const lockedMode = (await lockedModeRes.json()) as {
      ok: boolean;
      standaloneDesktop: boolean;
      standaloneLockEnabled: boolean;
    };
    assert.equal(lockedMode.ok, true);
    assert.equal(lockedMode.standaloneDesktop, true);
    assert.equal(lockedMode.standaloneLockEnabled, true);

    // Passwordless handshake now blocked on /api/auth/me
    const lockedMe = await app.request('http://127.0.0.1:18097/api/auth/me', {
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(lockedMe.status, 401);

    // Bootstrap returns 401 standalone_lock_enabled with Chinese error
    const lockedBootstrap = await app.request(
      'http://127.0.0.1:18097/api/auth/standalone-bootstrap',
      {
        method: 'POST',
        headers: { [STANDALONE_HEADER]: secret },
      }
    );
    assert.equal(lockedBootstrap.status, 401);
    const lockedBootstrapBody = (await lockedBootstrap.json()) as {
      ok: boolean;
      code: string;
      error: string;
    };
    assert.equal(lockedBootstrapBody.ok, false);
    assert.equal(lockedBootstrapBody.code, 'standalone_lock_enabled');
    assert.equal(lockedBootstrapBody.error, '已开启本地口令锁，请使用口令登录');

    // Password login still works while lock is enabled
    const loginRes = await app.request('http://127.0.0.1:18097/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: initialPassword }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    const cookiePair = setCookie.split(';')[0] ?? '';
    assert.match(cookiePair, /^wb_session=/);
    const loginBody = (await loginRes.json()) as { ok: boolean; csrfToken: string };
    assert.equal(loginBody.ok, true);

    // Session cookie works while lock is enabled
    const meBySession = await app.request('http://127.0.0.1:18097/api/auth/me', {
      headers: { cookie: cookiePair },
    });
    assert.equal(meBySession.status, 200);

    // Disable lock via dedicated endpoint + session + CSRF + handshake + currentPassword
    const disableRes = await app.request('http://127.0.0.1:18097/api/auth/standalone-lock', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [STANDALONE_HEADER]: secret,
        cookie: cookiePair,
        'x-csrf-token': loginBody.csrfToken,
      },
      body: JSON.stringify({
        action: 'disable',
        currentPassword: initialPassword,
      }),
    });
    assert.equal(disableRes.status, 200);
    const restoredMe = await app.request('http://127.0.0.1:18097/api/auth/me', {
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(restoredMe.status, 200);
    const restoredMode = (await (
      await app.request('http://127.0.0.1:18097/api/auth/mode')
    ).json()) as { standaloneLockEnabled: boolean };
    assert.equal(restoredMode.standaloneLockEnabled, false);

    // Standalone users can change their local password
    const changePwRes = await app.request('http://127.0.0.1:18097/api/auth/change-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [STANDALONE_HEADER]: secret },
      body: JSON.stringify({ currentPassword: initialPassword, newPassword: nextPassword }),
    });
    assert.equal(changePwRes.status, 200);

    const reloginRes = await app.request('http://127.0.0.1:18097/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: nextPassword }),
    });
    assert.equal(reloginRes.status, 200);
  } finally {
    db.close();
  }
});

test('Wave4 WP4.2: local OpenAI-compatible Agent gateway drives models/settings/test/chat with token masking', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const localToken = 'local-gateway-token-wave4-secret';
  const received: Array<{
    method: string;
    url: string;
    auth: string;
    body: Record<string, any>;
  }> = [];

  const suggestionReply = [
    '好的，已生成建议。',
    '',
    '```wb-suggestions',
    JSON.stringify([
      {
        actionName: 'task.create',
        payload: { title: '本地 Agent 建议任务', priority: '高' },
        summaryZh: '创建本地 Agent 建议任务',
      },
    ]),
    '```',
  ].join('\n');

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let parsed: Record<string, any> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>;
      } catch {
        parsed = {};
      }
      received.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: String(req.headers.authorization ?? ''),
        body: parsed,
      });
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      if (String(req.headers.authorization ?? '') !== `Bearer ${localToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
        return;
      }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const last = messages[messages.length - 1] as { content?: unknown } | undefined;
      const lastText = typeof last?.content === 'string' ? last.content : '';
      const content = lastText.includes('请只回复 OK') ? 'OK' : suggestionReply;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-local-test',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `http://127.0.0.1:${address.port}/v1/chat/completions`;

  try {
    const owner = createUser(db, {
      username: 'owner',
      password: 'wave4-local-agent-pass',
      role: 'super_admin',
    });
    const tok = createUserApiToken(db, {
      userId: owner.id,
      name: 'owner-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const { app } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      localAgentDeployment: TEST_LOCAL_AGENT_POLICY,
    });

    // Save local agent config: token accepted but never echoed in action response or GETs
    const saveRes = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'local_agent_config',
      value: {
        mode: 'openai_compat',
        name: '本地网关',
        endpoint,
        model: 'local-test-model',
        localToken,
      },
    });
    assert.equal(saveRes.status, 200);
    const savedValue = saveRes.body.data.value as Record<string, unknown>;
    assert.equal(savedValue.mode, 'openai_compat');
    assert.equal(savedValue.name, '本地网关');
    assert.equal(savedValue.endpoint, endpoint);
    assert.equal(savedValue.model, 'local-test-model');
    assert.equal(savedValue.hasLocalToken, true);
    assert.equal('localToken' in savedValue, false);
    assert.equal(saveRes.rawText.includes(localToken), false);

    // /api/ai/models is online with connected local agent + catalog
    const modelsRes = await app.request('http://127.0.0.1/api/ai/models', {
      headers: bearer(tok.plainToken),
    });
    assert.equal(modelsRes.status, 200);
    const modelsBody = (await modelsRes.json()) as {
      ok: boolean;
      online: boolean;
      connectedAgent: { name: string; driver: string; version: string } | null;
      catalog: { defaultModel: string; models: Array<{ id: string }> };
    };
    assert.equal(modelsBody.ok, true);
    assert.equal(modelsBody.online, false, 'unverified local agent must report online=false before first test');
    assert.equal((modelsBody as unknown as { configured?: boolean }).configured, true);
    assert.equal(modelsBody.connectedAgent?.name, '本地网关');
    assert.equal(modelsBody.connectedAgent?.driver, 'local-openai-compat');
    assert.equal(modelsBody.connectedAgent?.version, 'local');
    assert.equal(modelsBody.catalog.defaultModel, 'local-test-model');
    assert.ok(modelsBody.catalog.models.some((m) => m.id === 'local-test-model'));

    // GET /api/settings masks localToken
    const settingsRes = await app.request('http://127.0.0.1/api/settings', {
      headers: bearer(tok.plainToken),
    });
    assert.equal(settingsRes.status, 200);
    const settingsText = await settingsRes.text();
    assert.equal(settingsText.includes(localToken), false);
    const settingsBody = JSON.parse(settingsText) as {
      settings: { local_agent_config: Record<string, unknown> };
    };
    assert.equal(settingsBody.settings.local_agent_config.hasLocalToken, true);
    assert.equal('localToken' in settingsBody.settings.local_agent_config, false);

    // GET /api/settings/ai includes public localAgent config + standalone flag
    const aiSettingsRes = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: bearer(tok.plainToken),
    });
    assert.equal(aiSettingsRes.status, 200);
    const aiSettingsText = await aiSettingsRes.text();
    assert.equal(aiSettingsText.includes(localToken), false);
    const aiSettingsBody = JSON.parse(aiSettingsText) as {
      ok: boolean;
      relayOnline: boolean;
      standaloneDesktop: boolean;
      connectedAgent: { name: string } | null;
      localAgent: Record<string, unknown>;
    };
    assert.equal(aiSettingsBody.ok, true);
    assert.equal(aiSettingsBody.relayOnline, false, 'unverified local agent must report relayOnline=false before first test');
    assert.equal((aiSettingsBody as unknown as { configured?: boolean }).configured, true);
    assert.equal(aiSettingsBody.standaloneDesktop, false);
    assert.equal(aiSettingsBody.connectedAgent?.name, '本地网关');
    assert.equal(aiSettingsBody.localAgent.hasLocalToken, true);
    assert.equal(aiSettingsBody.localAgent.mode, 'openai_compat');
    assert.equal('localToken' in aiSettingsBody.localAgent, false);

    // Connectivity test (saved config) returns ok + latency
    const pingRes = await app.request('http://127.0.0.1/api/settings/local-agent/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({}),
    });
    assert.equal(pingRes.status, 200);
    const pingBody = (await pingRes.json()) as {
      ok: boolean;
      reply: string;
      latencyMs: number;
      agent: { name: string } | null;
    };
    assert.equal(pingBody.ok, true);
    assert.equal(pingBody.reply, 'OK');
    assert.equal(typeof pingBody.latencyMs, 'number');
    assert.ok(pingBody.latencyMs >= 0);
    assert.equal(pingBody.agent?.name, '本地网关');
    assert.equal(received.at(-1)?.auth, `Bearer ${localToken}`);

    // Draft config test omits localToken -> preserves stored token, does not persist draft
    const draftRes = await app.request('http://127.0.0.1/api/settings/local-agent/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({
        config: {
          mode: 'openai_compat',
          name: '草稿网关',
          endpoint,
          model: 'draft-model',
        },
      }),
    });
    assert.equal(draftRes.status, 200);
    const draftBody = (await draftRes.json()) as { ok: boolean; agent: { name: string } };
    assert.equal(draftBody.ok, true);
    assert.equal(draftBody.agent.name, '草稿网关');
    assert.equal(received.at(-1)?.auth, `Bearer ${localToken}`);
    assert.equal(received.at(-1)?.body.model, 'draft-model');
    assert.equal(readLocalAgentConfig(db, owner.id).name, '本地网关');

    // Invalid draft endpoint rejected with 400 validation_error
    const badDraftRes = await app.request('http://127.0.0.1/api/settings/local-agent/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({
        config: { mode: 'openai_compat', endpoint: 'not-a-valid-url' },
      }),
    });
    assert.equal(badDraftRes.status, 400);
    const badDraftBody = (await badDraftRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(badDraftBody.ok, false);
    assert.equal(badDraftBody.code, 'validation_error');
    assert.match(badDraftBody.error, /http/);

    // Real chat turn through local gateway + suggestion card generation
    const chatRes = await app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({ scopeId: 'global', message: '请帮我创建一个任务建议' }),
    });
    assert.equal(chatRes.status, 200);
    const chatBody = (await chatRes.json()) as {
      ok: boolean;
      reply: string;
      suggestions: Array<{ action_name: string; summary_zh: string }>;
    };
    assert.equal(chatBody.ok, true);
    assert.equal(chatBody.reply, '好的，已生成建议。');
    assert.equal(chatBody.suggestions.length, 1);
    assert.equal(chatBody.suggestions[0]?.action_name, 'task.create');
    assert.equal(chatBody.suggestions[0]?.summary_zh, '创建本地 Agent 建议任务');
    assert.ok(received.length >= 3);
    assert.ok(
      received.some(
        (r) =>
          r.url === '/v1/chat/completions' &&
          Array.isArray(r.body.messages) &&
          r.body.messages.length > 0
      )
    );

    // Chat history persisted with assistant reply
    const historyRes = await app.request('http://127.0.0.1/api/ai/chat?scopeId=global', {
      headers: bearer(tok.plainToken),
    });
    assert.equal(historyRes.status, 200);
    const historyBody = (await historyRes.json()) as {
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(historyBody.messages.length, 2);
    assert.equal(historyBody.messages[1]?.role, 'assistant');
    assert.equal(historyBody.messages[1]?.content, '好的，已生成建议。');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test('Wave4 WP4.2: unconfigured local Agent + offline Relay stays offline, and config normalization/token semantics are safe', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const owner = createUser(db, {
      username: 'owner',
      password: 'wave4-offline-pass',
      role: 'super_admin',
    });
    const tok = createUserApiToken(db, {
      userId: owner.id,
      name: 'owner-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const { app } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      localAgentDeployment: TEST_LOCAL_AGENT_POLICY,
    });

    const modelsRes = await app.request('http://127.0.0.1/api/ai/models', {
      headers: bearer(tok.plainToken),
    });
    assert.equal(modelsRes.status, 200);
    const modelsBody = (await modelsRes.json()) as {
      ok: boolean;
      online: boolean;
      connectedAgent: unknown;
      catalog: { defaultModel: string; models: unknown[] };
    };
    assert.equal(modelsBody.ok, true);
    assert.equal(modelsBody.online, false);
    assert.equal(modelsBody.connectedAgent, null);
    assert.equal(modelsBody.catalog.defaultModel, '');
    assert.equal(modelsBody.catalog.models.length, 0);

    const aiSettingsRes = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: bearer(tok.plainToken),
    });
    assert.equal(aiSettingsRes.status, 200);
    const aiSettings = (await aiSettingsRes.json()) as {
      relayOnline: boolean;
      connectedAgent: unknown;
      localAgent: Record<string, unknown>;
    };
    assert.equal(aiSettings.relayOnline, false);
    assert.equal(aiSettings.connectedAgent, null);
    assert.equal(aiSettings.localAgent.mode, 'disabled');
    assert.equal(aiSettings.localAgent.hasLocalToken, false);

    // Offline chat is rejected before any DB write
    const offlineChat = await app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({ scopeId: 'global', message: '离线时不应写入' }),
    });
    assert.equal(offlineChat.status, 503);
    const msgCount = db
      .prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE user_id = ?')
      .get(owner.id) as { c: number };
    assert.equal(Number(msgCount.c), 0);

    // Unit: normalizeLocalAgentConfig validation + token preservation/clearing
    const validEndpoint = 'http://127.0.0.1:18080/v1/chat/completions';
    const loopbackPolicy = { allowLoopbackHttp: true, allowedHosts: ['127.0.0.1'] };
    // Default policy rejects loopback HTTP endpoints; explicit approval allows them.
    assert.throws(
      () =>
        normalizeLocalAgentConfig({
          mode: 'openai_compat',
          endpoint: validEndpoint,
        }),
      /出站允许名单|回环 HTTP/
    );
    const saved = normalizeLocalAgentConfig(
      {
        mode: 'openai_compat',
        endpoint: validEndpoint,
        model: 'm1',
        localToken: 'secret-token-1',
      },
      undefined,
      loopbackPolicy
    );
    assert.equal(saved.localToken, 'secret-token-1');
    const pub = toPublicLocalAgentConfig(saved);
    assert.equal(pub.hasLocalToken, true);
    assert.equal('localToken' in pub, false);

    const preserved = normalizeLocalAgentConfig(
      { mode: 'openai_compat', endpoint: validEndpoint, name: 'renamed' },
      saved,
      loopbackPolicy
    );
    assert.equal(preserved.localToken, 'secret-token-1');
    assert.equal(preserved.name, 'renamed');

    assert.equal(
      normalizeLocalAgentConfig({ clearLocalToken: true }, saved, loopbackPolicy).localToken,
      ''
    );
    assert.equal(
      normalizeLocalAgentConfig({ localToken: '' }, saved, loopbackPolicy).localToken,
      ''
    );
    assert.equal(
      normalizeLocalAgentConfig({ localToken: '  new-token  ' }, saved, loopbackPolicy).localToken,
      'new-token'
    );
    // Address change requires re-entering the gateway token.
    assert.throws(
      () =>
        normalizeLocalAgentConfig(
          { mode: 'openai_compat', endpoint: 'http://127.0.0.1:18081/v1/chat/completions' },
          saved,
          loopbackPolicy
        ),
      /网关地址已变更，请重新填写本地网关令牌/
    );

    assert.throws(
      () => normalizeLocalAgentConfig({ mode: 'openai_compat', endpoint: 'ftp://bad' }),
      (err: unknown) =>
        err instanceof Error &&
        'status' in err &&
        (err as { status: number }).status === 400 &&
        /http/.test(err.message)
    );
    assert.throws(
      () => normalizeLocalAgentConfig({ mode: 'cli_claude', cliBin: 'claude\nrm -rf /' }),
      (err: unknown) =>
        err instanceof Error &&
        'code' in err &&
        (err as { code: string }).code === 'validation_error'
    );
    assert.throws(
      () => normalizeLocalAgentConfig({ mode: 'cli_codex', cliBin: 'codex; rm -rf /' }),
      /非法字符/
    );
    assert.throws(
      () => normalizeLocalAgentConfig({ mode: 'unknown_mode' as never }),
      /模式无效/
    );

    // Read helper defaults to owner and returns disabled when nothing saved
    const read = readLocalAgentConfig(db, owner.id);
    assert.deepEqual(read, DEFAULT_LOCAL_AGENT_CONFIG);
    const bridge = new LocalAgentBridge(db);
    assert.equal(bridge.isConfigured(owner.id), false);
    assert.equal(bridge.getConnectedAgent(owner.id), null);
  } finally {
    db.close();
  }
});

test('Wave4 WP4.2: local CLI bridge (claude / codex) executes trusted fixture via execFile with zero shell injection', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v4-cli-'));
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const owner = createUser(db, {
      username: 'owner',
      password: 'wave4-cli-pass',
      role: 'super_admin',
    });
    const tok = createUserApiToken(db, {
      userId: owner.id,
      name: 'owner-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const testExecution = {
      command: process.execPath,
      args: [CLI_FIXTURE],
    };
    const { app } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      localAgentDeployment: {
        mode: 'test',
        allowLoopbackHttp: true,
        allowCli: true,
        testCliExecution: testExecution,
      },
    });

    // Save cli_claude config without custom cliBin; execution is bound to the trusted fixture.
    const saveRes = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'local_agent_config',
      value: {
        mode: 'cli_claude',
        name: 'Mock Claude CLI',
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.data.value.mode, 'cli_claude');
    assert.equal(saveRes.body.data.value.cliBin, '');
    assert.equal(saveRes.body.data.value.hasLocalToken, false);

    // Models endpoint sees local CLI agent online
    const modelsRes = await app.request('http://127.0.0.1/api/ai/models', {
      headers: bearer(tok.plainToken),
    });
    assert.equal(modelsRes.status, 200);
    const modelsBody = (await modelsRes.json()) as {
      online: boolean;
      connectedAgent: { name: string; driver: string; version: string } | null;
      catalog: { defaultModel: string; models: Array<{ id: string }> };
    };
    assert.equal(modelsBody.online, false, 'unverified local CLI must report online=false before first test');
    assert.equal((modelsBody as unknown as { configured?: boolean }).configured, true);
    assert.equal(modelsBody.connectedAgent?.name, 'Mock Claude CLI');
    assert.equal(modelsBody.connectedAgent?.driver, 'local-cli-claude');
    assert.equal(modelsBody.connectedAgent?.version, 'local');
    assert.equal(modelsBody.catalog.defaultModel, 'cli-claude');
    assert.ok(modelsBody.catalog.models.some((m) => m.id === 'cli-claude'));

    // Connectivity test executes the injected trusted fixture via execFile.
    const testRes = await app.request('http://127.0.0.1/api/settings/local-agent/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({}),
    });
    assert.equal(testRes.status, 200);
    const testBody = (await testRes.json()) as {
      ok: boolean;
      reply: string;
      latencyMs: number;
      agent: { name: string } | null;
    };
    assert.equal(testBody.ok, true);
    assert.match(testBody.reply, /^fixture-cli-ok/);
    assert.equal(typeof testBody.latencyMs, 'number');
    assert.equal(testBody.agent?.name, 'Mock Claude CLI');

    // Shell injection payload is passed literally on stdin and NEVER executed.
    const injectedMarker = join(tmpDir, 'injected-marker');
    const maliciousPrompt =
      `请安全处理 $(touch ${injectedMarker}) ; touch ${injectedMarker} ` +
      '`touch ' +
      injectedMarker +
      '` && echo pwned';
    const chatRes = await app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({ scopeId: 'global', message: maliciousPrompt }),
    });
    assert.equal(chatRes.status, 200);
    const chatBody = (await chatRes.json()) as { ok: boolean; reply: string };
    assert.equal(chatBody.ok, true);
    assert.match(chatBody.reply, /^fixture-cli-ok/);
    assert.ok(chatBody.reply.includes(maliciousPrompt));
    assert.equal(existsSync(injectedMarker), false);

    // cli_codex mode also uses the trusted fixture execution without custom cliBin.
    const codexSave = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'local_agent_config',
      value: {
        mode: 'cli_codex',
        name: 'Mock Codex CLI',
      },
    });
    assert.equal(codexSave.status, 200);
    assert.equal(codexSave.body.data.value.mode, 'cli_codex');
    const codexTestRes = await app.request('http://127.0.0.1/api/settings/local-agent/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({}),
    });
    assert.equal(codexTestRes.status, 200);
    const codexTestBody = (await codexTestRes.json()) as {
      ok: boolean;
      reply: string;
      agent: { driver: string } | null;
    };
    assert.equal(codexTestBody.ok, true);
    assert.match(codexTestBody.reply, /^fixture-cli-ok/);
    assert.equal(codexTestBody.agent?.driver, 'local-cli-codex');

    // Failure fixture stderr (host path + token) must never surface to the client.
    const failApp = createApiApp({
      db,
      bindHost: '127.0.0.1',
      localAgentDeployment: {
        mode: 'test',
        allowLoopbackHttp: true,
        allowCli: true,
        testCliExecution: { command: process.execPath, args: [CLI_FIXTURE, '--fixture-fail'] },
      },
    }).app;
    const failRes = await failApp.request('http://127.0.0.1/api/settings/local-agent/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({}),
    });
    assert.equal(failRes.status, 502);
    const failBody = (await failRes.json()) as { ok: boolean; error: string };
    assert.equal(failBody.ok, false);
    assert.equal(failBody.error.includes('/opt/'), false);
    assert.equal(failBody.error.includes('sk-fixture-secret'), false);

    // Without an injected trusted test execution descriptor, CLI execution stays off:
    // saving a CLI mode is rejected (403) instead of trusting arbitrary host binaries.
    const realApp = createApiApp({
      db,
      bindHost: '127.0.0.1',
      localAgentDeployment: { mode: 'test', allowLoopbackHttp: true, allowCli: true },
    }).app;
    const missingSave = await postAction(realApp, tok.plainToken, 'user.settings.update', {
      key: 'local_agent_config',
      value: {
        mode: 'cli_claude',
        cliBin: join(tmpDir, 'does-not-exist-cli'),
      },
    });
    assert.equal(missingSave.status, 403);
    const missingTestRes = await realApp.request('http://127.0.0.1/api/settings/local-agent/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(tok.plainToken) },
      body: JSON.stringify({}),
    });
    assert.equal(missingTestRes.status, 403);
    const missingTestBody = (await missingTestRes.json()) as {
      ok: boolean;
      error: string;
    };
    assert.equal(missingTestBody.ok, false);
    assert.match(missingTestBody.error, /当前部署不允许本机 CLI 桥接/);
    assert.equal(missingTestBody.error.includes(tmpDir), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    db.close();
  }
});

test('B3: standalone owner binding, fail-closed lock, session clear, host defaults, and standalone-lock endpoint', async () => {
  const { isStandalonePasscodeLockEnabled } = await import('../src/auth/middleware.js');
  const { createSession, clearAllSessions } = await import('../src/auth/service.js');

  // 1. New super_admin defaults hostMemory/hostDocs=false while aiLimits remain true.
  const db = openDatabase(':memory:', { initSchema: true });
  const secret = 'b3-handshake-secret-0123456789abcdef';
  const controlSecret = 'b3-control-secret-fedcba9876543210';
  try {
    const cloudApp = createApiApp({ db, standaloneDesktop: false }).app;
    assert.equal(
      (await cloudApp.request('http://127.0.0.1:18097/api/auth/standalone-lock', { method: 'POST' })).status,
      404
    );

    const { app } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      standaloneHandshakeSecret: secret,
      standaloneControlSecret: controlSecret,
    });

    // Fresh desktop DB boot route refuses implicit auto-provision; approved first-use manual creates bound owner
    const firstHandshakeBoot = await app.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(firstHandshakeBoot.status, 409);
    assert.equal(((await firstHandshakeBoot.json()) as { code: string }).code, 'standalone_owner_uninitialized');
    const manual = await app.request('http://127.0.0.1:18097/api/auth/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'desktop_owner', displayName: '本地机主', via: 'manual' }),
    });
    assert.equal(manual.status, 201);
    const manualBody = (await manual.json()) as {
      ok: boolean;
      csrfToken: string;
      user: { id: string; aiPolicy: { hostMemory: boolean; hostDocs: boolean }; aiLimits?: { hostMemory: boolean; hostDocs: boolean } };
    };
    assert.equal(manualBody.ok, true);
    assert.equal(manualBody.user.aiPolicy.hostMemory, false);
    assert.equal(manualBody.user.aiPolicy.hostDocs, false);
    assert.equal(manualBody.user.aiLimits?.hostMemory, true);
    assert.equal(manualBody.user.aiLimits?.hostDocs, true);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM user_settings WHERE setting_key = '__standalone_owner_binding'").get() as { n: number }).n,
      1
    );
    const b1Cookie = (manual.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    assert.match(b1Cookie, /wb_session=/);
    assert.equal(manualBody.csrfToken.length > 0, true);

    // Repeating /standalone-bootstrap with valid本人 cookie reuses existing session
    const bootReuse = await app.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
      method: 'POST',
      headers: { [STANDALONE_HEADER]: secret, cookie: b1Cookie },
    });
    assert.equal(bootReuse.status, 200);
    const bReuse = (await bootReuse.json()) as { csrfToken: string; reused?: boolean };
    assert.equal(bReuse.csrfToken, manualBody.csrfToken);
    assert.equal(bReuse.reused, true);
    const b1Body = manualBody;

    // Generic user.settings.update blocks standalone_lock and protected owner binding keys
    for (const [k, v] of [['standalone_lock', { enabled: true }], ['__standalone_owner_binding', { ownerUserId: 'evil' }]] as const) {
      const r = await app.request('http://127.0.0.1:18097/api/actions/user.settings.update', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: b1Cookie, 'x-csrf-token': b1Body.csrfToken },
        body: JSON.stringify({ via: 'web', payload: { key: k, value: v } }),
      });
      assert.equal(r.status, 403);
    }

  const postLock = (body: Record<string, unknown>, cookie = b1Cookie, csrf = b1Body.csrfToken) =>
    app.request('http://127.0.0.1:18097/api/auth/standalone-lock', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [STANDALONE_HEADER]: secret, cookie, 'x-csrf-token': csrf },
      body: JSON.stringify(body),
    });

  // First-time enable on fresh DB without knowing random initial password
  assert.equal((await postLock({ action: 'enable', newPassword: 'new-pass-1', confirmPassword: 'wrong' })).status, 400);
  const enabled = await postLock({ action: 'enable', newPassword: 'first-pass-123', confirmPassword: 'first-pass-123' });
  assert.equal(enabled.status, 200);
  const newCookie = (enabled.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const enabledBody = (await enabled.json()) as { ok: boolean; enabled: boolean; csrfToken: string };
  assert.equal(enabledBody.enabled, true);
  assert.notEqual(newCookie, b1Cookie);

  // Old session revoked -> 401; wrong currentPassword on disable -> 401; valid disable revokes previous session
  assert.equal((await app.request('http://127.0.0.1:18097/api/auth/me', { headers: { cookie: b1Cookie } })).status, 401);
  assert.equal((await postLock({ action: 'disable', currentPassword: 'wrong-password' }, newCookie, enabledBody.csrfToken)).status, 401);
  const disabled = await postLock({ action: 'disable', currentPassword: 'first-pass-123' }, newCookie, enabledBody.csrfToken);
  assert.equal(disabled.status, 200);
  assert.equal((await app.request('http://127.0.0.1:18097/api/auth/me', { headers: { cookie: newCookie } })).status, 401);

    // Corrupt standalone_lock JSON fails closed -> true
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'standalone_lock', '{not-json', ?)
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json`
    ).run(b1Body.user.id, new Date().toISOString());
    assert.equal(isStandalonePasscodeLockEnabled(db), true);
    assert.equal(
      (await app.request('http://127.0.0.1:18097/api/auth/me', { headers: { [STANDALONE_HEADER]: secret } })).status,
      401
    );

    // Repair lock row, then test disabled bound owner never falls back to second super_admin
    db.prepare("DELETE FROM user_settings WHERE setting_key = 'standalone_lock'").run();
    createUser(db, { username: 'second-admin', password: 'second-pass-123', role: 'super_admin' });
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(b1Body.user.id);
    assert.equal(
      (await app.request('http://127.0.0.1:18097/api/auth/me', { headers: { [STANDALONE_HEADER]: secret } })).status,
      401
    );

    // clearAllSessions removes leftover sessions
    const sess = createSession(db, b1Body.user.id, 'test');
    assert.ok(sess.sessionId);
    assert.equal(clearAllSessions(db) >= 1, true);
  } finally {
    db.close();
  }

  // 2. Multi-admin legacy DB with no binding refuses automatic selection; password login binds it.
  const multiDb = openDatabase(':memory:', { initSchema: true });
  try {
    createUser(multiDb, { username: 'sa1', password: 'sa1-pass-123', role: 'super_admin' });
    createUser(multiDb, { username: 'sa2', password: 'sa2-pass-123', role: 'super_admin' });
    const { app } = createApiApp({
      db: multiDb,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      standaloneHandshakeSecret: secret,
    });
    // Ambiguous -> no passwordless auto-auth
    assert.equal(
      (await app.request('http://127.0.0.1:18097/api/auth/me', { headers: { [STANDALONE_HEADER]: secret } })).status,
      401
    );
    // Password login as sa2 binds sa2 as owner
    const login = await app.request('http://127.0.0.1:18097/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'sa2', password: 'sa2-pass-123' }),
    });
    assert.equal(login.status, 200);
    const me = await app.request('http://127.0.0.1:18097/api/auth/me', {
      headers: { [STANDALONE_HEADER]: secret },
    });
    assert.equal(me.status, 200);
    const meBody = (await me.json()) as { actor: { username: string } };
    assert.equal(meBody.actor.username, 'sa2');
  } finally {
    multiDb.close();
  }

  // 3. Query error in isStandalonePasscodeLockEnabled fails closed (returns true)
  const brokenDb = { prepare() { throw new Error('sqlite boom'); } } as unknown as Parameters<typeof isStandalonePasscodeLockEnabled>[0];
  assert.equal(isStandalonePasscodeLockEnabled(brokenDb), true);
});

test('B3-R2 P1-2 & P1-3: unified owner binding, desktop session gate, and fail-closed lock corruption/conflict', async () => {
  const { isStandalonePasscodeLockEnabled } = await import('../src/auth/middleware.js');
  const { clearAllSessions } = await import('../src/auth/service.js');
  const secret = 'b3-handshake-secret-0123456789abcdef';
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const sa1 = createUser(db, { username: 'sa1', password: 'sa1-pass-123', role: 'super_admin' });
    const sa2 = createUser(db, { username: 'sa2', password: 'sa2-pass-123', role: 'super_admin' });
    const { app } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      standaloneHandshakeSecret: secret,
    });
    const loginReq = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      app.request('http://127.0.0.1:18097/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const meForCookie = async (cookie: string) =>
      (await (await app.request('http://127.0.0.1:18097/api/auth/me', { headers: { cookie } })).json()) as {
        actor: { userId: string; desktopAuth?: boolean };
      };

    // Unbound multi-admin refuses omitted-username login
    assert.equal((await loginReq({ password: 'sa2-pass-123' }, { [STANDALONE_HEADER]: secret })).status, 400);

    // sa2 login with valid handshake binds sa2, mints desktopAuth=true, and unlocks local bridge
    const sa2Desktop = await loginReq({ username: 'sa2', password: 'sa2-pass-123' }, { [STANDALONE_HEADER]: secret });
    assert.equal(sa2Desktop.status, 200);
    const sa2Cookie = (sa2Desktop.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const sa2Csrf = ((await sa2Desktop.json()) as { csrfToken: string }).csrfToken;
    const sa2Me = await meForCookie(sa2Cookie);
    assert.equal(sa2Me.actor.userId, sa2.id);
    assert.equal(sa2Me.actor.desktopAuth, true);
    const saveLocal = await app.request('http://127.0.0.1:18097/api/actions/user.settings.update', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sa2Cookie, 'x-csrf-token': sa2Csrf },
      body: JSON.stringify({ via: 'web', payload: { key: 'local_agent_config', value: { mode: 'openai_compat', endpoint: 'http://127.0.0.1:11434/v1' } } }),
    });
    assert.equal(saveLocal.status, 200);

    // Omitted-username personal login targets bound sa2 (not sa1); without handshake -> desktopAuth=false
    const omitted = await loginReq({ password: 'sa2-pass-123' });
    assert.equal(omitted.status, 200);
    const plainCookie = (omitted.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const plainMe = await meForCookie(plainCookie);
    assert.equal(plainMe.actor.userId, sa2.id);
    assert.equal(plainMe.actor.desktopAuth, false);

    // Non-owner sa1 with handshake and cloud login both get desktopAuth=false
    const sa1Res = await loginReq({ username: 'sa1', password: 'sa1-pass-123' }, { [STANDALONE_HEADER]: secret });
    assert.equal((await meForCookie((sa1Res.headers.get('set-cookie') ?? '').split(';')[0] ?? '')).actor.desktopAuth, false);
    const cloudApp = createApiApp({ db, standaloneDesktop: false }).app;
    const cloudLogin = await cloudApp.request('http://127.0.0.1:18097/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [STANDALONE_HEADER]: secret },
      body: JSON.stringify({ username: 'sa2', password: 'sa2-pass-123' }),
    });
    const cloudMe = (await (
      await cloudApp.request('http://127.0.0.1:18097/api/auth/me', {
        headers: { cookie: (cloudLogin.headers.get('set-cookie') ?? '').split(';')[0] ?? '' },
      })
    ).json()) as { actor: { desktopAuth?: boolean } };
    assert.equal(cloudMe.actor.desktopAuth, false);

    // Enable lock, clear sessions (simulate restart), then unlock with handshake restores desktop session & bridge
    const lockOn = await app.request('http://127.0.0.1:18097/api/auth/standalone-lock', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [STANDALONE_HEADER]: secret, cookie: sa2Cookie, 'x-csrf-token': sa2Csrf },
      body: JSON.stringify({ action: 'enable', newPassword: 'first-pass-123', confirmPassword: 'first-pass-123' }),
    });
    assert.equal(lockOn.status, 200);
    clearAllSessions(db);
    const unlock = await loginReq({ password: 'first-pass-123' }, { [STANDALONE_HEADER]: secret });
    assert.equal(unlock.status, 200);
    const unlockCookie = (unlock.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const unlockCsrf = ((await unlock.json()) as { csrfToken: string }).csrfToken;
    assert.equal((await meForCookie(unlockCookie)).actor.desktopAuth, true);
    const afterUnlockSave = await app.request('http://127.0.0.1:18097/api/actions/user.settings.update', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: unlockCookie, 'x-csrf-token': unlockCsrf },
      body: JSON.stringify({ via: 'web', payload: { key: 'local_agent_config', value: { mode: 'openai_compat', endpoint: 'http://127.0.0.1:11434/v1' } } }),
    });
    assert.equal(afterUnlockSave.status, 200);

    // P1-3: legacy lock compatibility, corrupt configured/combination fail-closed, and multi-row conflict
    const setLockRow = (uid: string, json: string) =>
      db.prepare(
        `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
         VALUES (?, 'standalone_lock', ?, ?)
         ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json`
      ).run(uid, json, new Date().toISOString());
    const tryDisable = () =>
      app.request('http://127.0.0.1:18097/api/auth/standalone-lock', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [STANDALONE_HEADER]: secret, cookie: unlockCookie, 'x-csrf-token': unlockCsrf },
        body: JSON.stringify({ action: 'disable', currentPassword: 'first-pass-123' }),
      });

    setLockRow(sa2.id, JSON.stringify({ enabled: true }));
    assert.equal(isStandalonePasscodeLockEnabled(db), true);
    setLockRow(sa2.id, JSON.stringify({ enabled: false }));
    assert.equal(isStandalonePasscodeLockEnabled(db), false);

    for (const bad of [
      '{"enabled":false,"configured":"bad"}',
      '{"enabled":false,"configured":null}',
      '{"enabled":true,"configured":false}',
    ]) {
      setLockRow(sa2.id, bad);
      assert.equal(isStandalonePasscodeLockEnabled(db), true);
      const r = await tryDisable();
      assert.equal(r.status, 409);
      assert.equal(isStandalonePasscodeLockEnabled(db), true);
    }

    setLockRow(sa2.id, JSON.stringify({ enabled: false, configured: true }));
    setLockRow(sa1.id, JSON.stringify({ enabled: true }));
    assert.equal(isStandalonePasscodeLockEnabled(db), true);
    const conflictRes = await tryDisable();
    assert.equal(conflictRes.status, 409);
    assert.equal(isStandalonePasscodeLockEnabled(db), true);
  } finally {
    db.close();
  }
});

test('B3-R2 deferred: tx re-check, reset guard, and SSE lock cutoff (P1-4 & P1-7)', async () => {
  const { revokeSession } = await import('../src/auth/service.js');
  const secret = 'b3-handshake-secret-0123456789abcdef';
  const db = openDatabase(':memory:', { initSchema: true });
  let hubToClose: { close: () => void } | null = null;
  try {
    const sa1 = createUser(db, { username: 'sa1', password: 'sa1-pass-123', role: 'super_admin' });
    const sa2 = createUser(db, { username: 'sa2', password: 'sa2-pass-123', role: 'super_admin' });
    const mem = createUser(db, { username: 'mem1', password: 'second-pass-123', role: 'member' });
    const { app, sseHub } = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      standaloneHandshakeSecret: secret,
    });
    hubToClose = sseHub;
    const sa2DesktopLogin = await app.request('http://127.0.0.1:18097/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [STANDALONE_HEADER]: secret },
      body: JSON.stringify({ username: 'sa2', password: 'sa2-pass-123' }),
    });
    assert.equal(sa2DesktopLogin.status, 200);
    const sa2Cookie = (sa2DesktopLogin.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const sa2Body = (await sa2DesktopLogin.json()) as { csrfToken: string };

    // P1 #7: both handshake SSE stream and cookie SSE stream stop delivering after lock
    const handshakeSse = await app.request('http://127.0.0.1:18097/api/stream', { headers: { [STANDALONE_HEADER]: secret } });
    const cookieSse = await app.request('http://127.0.0.1:18097/api/stream', { headers: { cookie: sa2Cookie } });
    assert.equal(handshakeSse.status, 200);
    assert.equal(cookieSse.status, 200);
    const readChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      const res = await reader.read();
      return res.done ? null : new TextDecoder().decode(res.value);
    };
    const emit = (id: string) =>
      sseHub.broadcastToUsers([sa2.id], { type: 'mutation', actionName: 'task.create', entityType: 'task', entityId: id, projectId: null, actorId: sa2.id, timestamp: new Date().toISOString() });
    const hReader = handshakeSse.body!.getReader();
    const cReader = cookieSse.body!.getReader();
    assert.match((await readChunk(hReader)) ?? '', /connected/);
    assert.match((await readChunk(cReader)) ?? '', /connected/);
    emit('pre');
    assert.match((await readChunk(hReader)) ?? '', /"entityId":"pre"/);
    assert.match((await readChunk(cReader)) ?? '', /"entityId":"pre"/);

    const postLock = (body: BodyInit, cookie: string, csrf: string) =>
      app.request('http://127.0.0.1:18097/api/auth/standalone-lock', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [STANDALONE_HEADER]: secret, cookie, 'x-csrf-token': csrf },
        body,
        ...(typeof body !== 'string' ? { duplex: 'half' } : {}),
      } as RequestInit);
    const lockRes = await postLock(
      JSON.stringify({ action: 'enable', newPassword: 'first-pass-123', confirmPassword: 'first-pass-123' }),
      sa2Cookie,
      sa2Body.csrfToken
    );
    assert.equal(lockRes.status, 200);
    const lockedCookie = (lockRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const lockedBody = (await lockRes.json()) as { csrfToken: string };
    emit('post');
    assert.equal(await readChunk(hReader), null);
    assert.equal(await readChunk(cReader), null);

    // P1 #7 (disable & change): cookie stream closes on disable; both streams close on password change while unlocked
    const lcReader = (await app.request('http://127.0.0.1:18097/api/stream', { headers: { cookie: lockedCookie } })).body!.getReader();
    assert.match((await readChunk(lcReader)) ?? '', /connected/);
    const disableRes = await postLock(
      JSON.stringify({ action: 'disable', currentPassword: 'first-pass-123' }),
      lockedCookie,
      lockedBody.csrfToken
    );
    assert.equal(disableRes.status, 200);
    const unlockedCookie = (disableRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const unlockedBody = (await disableRes.json()) as { csrfToken: string };
    emit('after-disable');
    assert.equal(await readChunk(lcReader), null);

    const hSse2 = (await app.request('http://127.0.0.1:18097/api/stream', { headers: { [STANDALONE_HEADER]: secret } })).body!.getReader();
    const cSse2 = (await app.request('http://127.0.0.1:18097/api/stream', { headers: { cookie: unlockedCookie } })).body!.getReader();
    assert.match((await readChunk(hSse2)) ?? '', /connected/);
    assert.match((await readChunk(cSse2)) ?? '', /connected/);
    const changeRes = await postLock(
      JSON.stringify({ action: 'change', currentPassword: 'first-pass-123', newPassword: 'first-pass-1232', confirmPassword: 'first-pass-1232' }),
      unlockedCookie,
      unlockedBody.csrfToken
    );
    assert.equal(changeRes.status, 200);
    const changedCookie = (changeRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const changedBody = (await changeRes.json()) as { csrfToken: string };
    emit('after-change');
    assert.equal(await readChunk(hSse2), null);
    assert.equal(await readChunk(cSse2), null);

    // P1 #4: lock state mutated while request body streams must fail 409 and mint no new session
    const driftBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        db.prepare("UPDATE user_settings SET value_json = ?, updated_at = ? WHERE setting_key = 'standalone_lock'").run(
          JSON.stringify({ enabled: true, configured: true }),
          '2099-01-01T00:00:00.000Z'
        );
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ action: 'enable', currentPassword: 'first-pass-1232' })));
        controller.close();
      },
    });
    const driftRes = await postLock(driftBody, changedCookie, changedBody.csrfToken);
    assert.equal(driftRes.status, 409);

    // P1 #4: session revoked while request body streams must fail 401 and mint no session
    const sidToRevoke = changedCookie.split('=')[1] ?? '';
    const streamBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        revokeSession(db, sidToRevoke);
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ action: 'disable', currentPassword: 'first-pass-1232' })));
        controller.close();
      },
    });
    const staleLockRes = await postLock(streamBody, changedCookie, changedBody.csrfToken);
    assert.equal(staleLockRes.status, 401);
    const remainingSessions = (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(sa2.id) as { n: number }).n;
    assert.equal(remainingSessions, 0);

    // P1 #4: standalone + enterprise extension blocks generic admin.user.reset_password on bound owner, allows member; cloud unchanged
    const entStandalone = createApiApp({
      db,
      bindHost: '127.0.0.1',
      standaloneDesktop: true,
      standaloneHandshakeSecret: secret,
      edition: 'enterprise',
    }).app;
    const tokSa1 = createUserApiToken(db, { userId: sa1.id, name: 'sa1-tok', scopes: ['full'], allowDirectWrite: true });
    const resetOwner = await postAction(entStandalone, tokSa1.plainToken, 'admin.user.reset_password', {
      userId: sa2.id,
      newPassword: 'new-strong-password-99',
    });
    assert.equal(resetOwner.status, 403);
    const resetMem = await postAction(entStandalone, tokSa1.plainToken, 'admin.user.reset_password', {
      userId: mem.id,
      newPassword: 'new-strong-password-99',
    });
    assert.equal(resetMem.status, 200);
    const entCloud = createApiApp({ db, standaloneDesktop: false, edition: 'enterprise' }).app;
    const cloudReset = await postAction(entCloud, tokSa1.plainToken, 'admin.user.reset_password', {
      userId: sa2.id,
      newPassword: 'new-strong-password-99',
    });
    assert.equal(cloudReset.status, 200);
  } finally {
    hubToClose?.close();
    db.close();
  }
});

test('Widget bootstrap: pinned top3 open tasks without due date appear in weekTasks', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'widget-top3-owner',
    password: 'wave4-local-agent-pass',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'widget-top3-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app } = createApiApp({ db, edition: 'enterprise' });
  try {
    const today = '2026-12-27';
    const noDueCreate = await postAction(app, tok.plainToken, 'task.create', {
      title: '无截止日期但钉选今日重点',
    });
    assert.equal(noDueCreate.status, 200);
    const noDueId = (noDueCreate.body.data as { task: { id: string } }).task.id;
    const pinNoDue = await postAction(app, tok.plainToken, 'task.set_top3', {
      id: noDueId,
      date: today,
      pinned: true,
    });
    assert.equal(pinNoDue.status, 200);

    const dueTodayCreate = await postAction(app, tok.plainToken, 'task.create', {
      title: '今日到期且钉选今日重点',
      dueDate: today,
    });
    assert.equal(dueTodayCreate.status, 200);
    const dueTodayId = (dueTodayCreate.body.data as { task: { id: string } }).task.id;
    const pinDueToday = await postAction(app, tok.plainToken, 'task.set_top3', {
      id: dueTodayId,
      date: today,
      pinned: true,
    });
    assert.equal(pinDueToday.status, 200);

    const res = await app.request(
      `http://127.0.0.1/api/widget/bootstrap?date=${today}&tz=Asia/Shanghai`,
      { headers: bearer(tok.plainToken) }
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      weekTasks: Array<{ id: string; pinned_top3_date: string; due_date: string }>;
      stats: { openWeekCount: number };
    };
    const ids = body.weekTasks.map((t) => t.id);
    assert.ok(ids.includes(noDueId), 'pinned top3 task without due date must be included in weekTasks');
    assert.equal(ids.filter((id) => id === noDueId).length, 1, 'weekTasks must not duplicate pinned task');
    assert.equal(ids.filter((id) => id === dueTodayId).length, 1, 'dedupe pinned task already in today group');
    assert.equal(body.stats.openWeekCount, body.weekTasks.length);
  } finally {
    db.close();
  }
});
