import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createApiApp, STRICT_CSP_HEADER } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { countUnreadLearningDays } from '../src/routes/workspace-shared.js';

process.env.WB_NEWS_BUILTIN_SOURCES = '0';

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function addDaysYmd(baseYmd: string, delta: number): string {
  return new Date(Date.parse(`${baseYmd}T00:00:00Z`) + delta * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

function upsertSetting(
  db: DatabaseSync,
  userId: string,
  key: string,
  value: unknown
): void {
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, setting_key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`
  ).run(userId, key, JSON.stringify(value), new Date().toISOString());
}

test('Wave5 WP C1: GET /api/bootstrap returns complete consolidated payload with masking and matches individual endpoints', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'boot-admin', password: 'boot-admin-pass', role: 'super_admin' });
  const token = createUserApiToken(db, {
    userId: sa.id,
    name: 'boot-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const relayAgentToken = 'local-agent-super-secret-token-8291';
  const { app, relayBridge } = createApiApp({
    db,
    relayAgentToken,
    localAgentDeployment: { mode: 'test', allowLoopbackHttp: true, allowCli: true },
  });
  const localToken = 'local-agent-super-secret-token-8291';

  try {
    // 1. Unauthenticated bootstrap is rejected
    const unauthRes = await app.request('http://127.0.0.1/api/bootstrap');
    assert.equal(unauthRes.status, 401);
    const unauthBody = (await unauthRes.json()) as { ok: boolean; code: string };
    assert.equal(unauthBody.ok, false);
    assert.equal(unauthBody.code, 'unauthorized');

    // Configure relay catalog/agent metadata so aiStatus is populated
    const catalogRes = await app.request('http://127.0.0.1/api/relay/catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${relayAgentToken}` },
      body: JSON.stringify({
        defaultModel: 'demo/bootstrap-model',
        models: [{ id: 'demo/bootstrap-model', label: 'Bootstrap Model' }],
        agent: { name: 'Bootstrap Agent', driver: 'openai-compat', version: '1.0.0' },
      }),
    });
    assert.equal(catalogRes.status, 200);

    // Persist a local agent config with plaintext token (must be masked everywhere)
    upsertSetting(db, sa.id, 'local_agent_config', {
      mode: 'openai_compat',
      name: '本地 Agent',
      endpoint: 'https://gateway.example.com/v1/chat/completions',
      model: 'local-model',
      localToken,
      cliBin: '',
    });

    // Seed real workspace data through the public endpoint
    const seedRes = await app.request('http://127.0.0.1/api/onboarding/seed-demo', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
    });
    assert.equal(seedRes.status, 200);

    // Create one newer change batch after seed so latestActiveChange is deterministic
    await new Promise((resolve) => setTimeout(resolve, 10));
    const createTaskRes = await app.request('http://127.0.0.1/api/actions/task.create', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({
        via: 'web',
        payload: { projectId: null, title: 'Bootstrap newest task', priority: '高' },
      }),
    });
    assert.equal(createTaskRes.status, 200);

    // Insert an undone batch with a newer timestamp: it must not count or appear as latest active
    db.prepare(
      `INSERT INTO change_batches (
         id, user_id, project_id, action_name, via, entries_json, summary_zh, undone, undone_at, created_at
       ) VALUES (?, ?, NULL, ?, 'web', '[]', ?, 1, ?, ?)`
    ).run(
      'bat_undone_bootstrap_test',
      sa.id,
      'task.update',
      '已撤销的变更',
      new Date().toISOString(),
      '2099-01-01T00:00:00.000Z'
    );

    // Mark one learning day as read so unreadLearningCount drops from 4 to 3
    const learningRes = await app.request('http://127.0.0.1/api/learning', {
      headers: bearer(token.plainToken),
    });
    assert.equal(learningRes.status, 200);
    const learningBody = (await learningRes.json()) as { days: Array<{ day: string }> };
    assert.equal(learningBody.days.length, 4);
    const readDay = learningBody.days[0]!.day;
    const progressRes = await app.request(
      `http://127.0.0.1/api/learning/${encodeURIComponent(readDay)}/progress`,
      {
        method: 'POST',
        headers: authHeaders(token.plainToken),
        body: JSON.stringify({ read: true }),
      }
    );
    assert.equal(progressRes.status, 200);
    assert.equal(countUnreadLearningDays(db, sa.id), 3);

    // Query consolidated bootstrap first screen with explicit date window
    const today = new Date().toISOString().slice(0, 10);
    const from = addDaysYmd(today, -15);
    const to = addDaysYmd(today, 45);
    const bootstrapRes = await app.request(
      `http://127.0.0.1/api/bootstrap?today=${today}&from=${from}&to=${to}`,
      { headers: bearer(token.plainToken) }
    );
    assert.equal(bootstrapRes.status, 200);
    const bootstrapText = await bootstrapRes.text();
    assert.equal(bootstrapText.includes(localToken), false, 'bootstrap must never leak localToken plaintext');
    const bootstrap = JSON.parse(bootstrapText) as {
      ok: boolean;
      today: string;
      projects: unknown[];
      tasks: unknown[];
      events: unknown[];
      inbox: unknown[];
      settings: Record<string, unknown>;
      healthMeta: {
        snapshot: Record<string, unknown>;
        siyuan: Record<string, unknown>;
      };
      aiStatus: {
        online: boolean;
        catalog: Record<string, unknown>;
        connectedAgent: { agentDisplayName: string; name?: string; driver?: string } | null;
      };
      unreadLearningCount: number;
      recentChangeCount: number;
      latestActiveChange: Record<string, unknown> | null;
    };

    assert.equal(bootstrap.ok, true);
    assert.equal(bootstrap.today, today);
    assert.ok(Array.isArray(bootstrap.projects) && bootstrap.projects.length === 3);
    assert.ok(Array.isArray(bootstrap.tasks) && bootstrap.tasks.length >= 6);
    assert.ok(Array.isArray(bootstrap.events) && bootstrap.events.length > 0);
    assert.ok(Array.isArray(bootstrap.inbox) && bootstrap.inbox.length === 1);

    // Match individual endpoints field-for-field
    const projectsRes = await app.request('http://127.0.0.1/api/projects', {
      headers: bearer(token.plainToken),
    });
    assert.equal(projectsRes.status, 200);
    const projectsBody = (await projectsRes.json()) as { projects: unknown[] };
    assert.deepEqual(bootstrap.projects, projectsBody.projects);

    const tasksRes = await app.request(`http://127.0.0.1/api/tasks?today=${today}`, {
      headers: bearer(token.plainToken),
    });
    assert.equal(tasksRes.status, 200);
    const tasksBody = (await tasksRes.json()) as { tasks: unknown[] };
    assert.deepEqual(bootstrap.tasks, tasksBody.tasks);

    const calendarRes = await app.request(
      `http://127.0.0.1/api/calendar/range?from=${from}&to=${to}`,
      { headers: bearer(token.plainToken) }
    );
    assert.equal(calendarRes.status, 200);
    const calendarBody = (await calendarRes.json()) as { items: unknown[] };
    assert.deepEqual(bootstrap.events, calendarBody.items);

    const inboxRes = await app.request('http://127.0.0.1/api/inbox?status=pending', {
      headers: bearer(token.plainToken),
    });
    assert.equal(inboxRes.status, 200);
    const inboxBody = (await inboxRes.json()) as { items: unknown[] };
    assert.deepEqual(bootstrap.inbox, inboxBody.items);

    const settingsRes = await app.request('http://127.0.0.1/api/settings', {
      headers: bearer(token.plainToken),
    });
    assert.equal(settingsRes.status, 200);
    const settingsBody = (await settingsRes.json()) as { settings: Record<string, unknown> };
    assert.deepEqual(bootstrap.settings, settingsBody.settings);
    const localAgent = bootstrap.settings.local_agent_config as Record<string, unknown>;
    assert.equal(localAgent.hasLocalToken, true);
    assert.equal('localToken' in localAgent, false);

    const healthRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: bearer(token.plainToken),
    });
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as {
      snapshot: Record<string, unknown>;
      siyuan: Record<string, unknown>;
    };
    assert.deepEqual(bootstrap.healthMeta.snapshot, healthBody.snapshot);
    assert.deepEqual(bootstrap.healthMeta.siyuan, healthBody.siyuan);

    const modelsMatchRes = await app.request('http://127.0.0.1/api/ai/models', {
      headers: bearer(token.plainToken),
    });
    assert.equal(modelsMatchRes.status, 200);
    const modelsMatchBody = (await modelsMatchRes.json()) as {
      online: boolean;
      catalog: Record<string, unknown>;
      connectedAgent: { agentDisplayName: string; name?: string; driver?: string } | null;
    };
    assert.equal(bootstrap.aiStatus.online, modelsMatchBody.online);
    assert.deepEqual(bootstrap.aiStatus.catalog, modelsMatchBody.catalog);
    assert.deepEqual(bootstrap.aiStatus.connectedAgent, modelsMatchBody.connectedAgent);
    assert.equal(bootstrap.aiStatus.connectedAgent?.agentDisplayName, '个人 Agent');
    assert.equal(bootstrap.aiStatus.connectedAgent?.driver, undefined);

    assert.equal(bootstrap.unreadLearningCount, 3);

    const changesRes = await app.request('http://127.0.0.1/api/changes?limit=30', {
      headers: bearer(token.plainToken),
    });
    assert.equal(changesRes.status, 200);
    const changesBody = (await changesRes.json()) as {
      batches: Array<Record<string, unknown>>;
    };
    const activeBatches = changesBody.batches.filter((b) => b.undone !== true);
    assert.equal(bootstrap.recentChangeCount, activeBatches.length);
    assert.deepEqual(bootstrap.latestActiveChange, activeBatches[0]);
    assert.equal(bootstrap.latestActiveChange?.actionName, 'task.create');
    assert.equal(bootstrap.latestActiveChange?.userId, sa.id);
    assert.notEqual(bootstrap.latestActiveChange?.id, 'bat_undone_bootstrap_test');
  } finally {
    relayBridge.close();
    db.close();
  }
});

test('Wave5 WP C3: static assets and SPA fallback are gzip-compressed with cache and security headers', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const tmpRoot = mkdtempSync(join(tmpdir(), 'wb-gzip-static-'));
  const { app } = createApiApp({ db, staticDir: tmpRoot });

  try {
    mkdirSync(join(tmpRoot, 'assets'), { recursive: true });
    const appJs =
      'export const marker = "bootstrap-gzip-test";\n' +
      Array.from({ length: 40 }, (_, i) => `export const value${i} = ${i};\n`).join('');
    const appCss =
      '.app-shell { color: #123456; background: #ffffff; }\n' +
      Array.from({ length: 40 }, (_, i) => `.pad-${i} { padding: ${i}px; margin: ${i}px; }\n`).join('');
    const indexHtml =
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Workbench Gzip</title></head>' +
      `<body><div id="root">${'workbench-static-fallback-content-'.repeat(20)}</div></body></html>`;
    const smallJs = 'export const tiny = 1;\n';

    writeFileSync(join(tmpRoot, 'assets', 'app.js'), appJs);
    writeFileSync(join(tmpRoot, 'assets', 'app.css'), appCss);
    writeFileSync(join(tmpRoot, 'index.html'), indexHtml);
    writeFileSync(join(tmpRoot, 'assets', 'tiny.js'), smallJs);

    const assertSecurityHeaders = (res: Response): void => {
      assert.equal(res.headers.get('content-security-policy'), STRICT_CSP_HEADER);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('referrer-policy'), 'same-origin');
    };

    const assertGzip = async (
      path: string,
      original: string,
      expectedType: RegExp,
      expectedCache: string
    ): Promise<void> => {
      const res = await app.request(`http://127.0.0.1${path}`, {
        headers: { 'accept-encoding': 'gzip, deflate, br' },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', expectedType);
      assert.equal(res.headers.get('content-encoding'), 'gzip');
      assert.match(res.headers.get('vary') ?? '', /Accept-Encoding/i);
      assert.equal(res.headers.get('cache-control'), expectedCache);
      assertSecurityHeaders(res);
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(gunzipSync(body).toString('utf8'), original);
    };

    // Compressed assets & SPA root
    await assertGzip(
      '/assets/app.js',
      appJs,
      /^application\/javascript/,
      'public, max-age=31536000, immutable'
    );
    await assertGzip(
      '/assets/app.css',
      appCss,
      /^text\/css/,
      'public, max-age=31536000, immutable'
    );
    await assertGzip('/', indexHtml, /^text\/html/, 'no-cache');
    await assertGzip('/projects/demo', indexHtml, /^text\/html/, 'no-cache');

    // Repeated request exercises cached gzip bytes
    const cachedRes = await app.request('http://127.0.0.1/assets/app.js', {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(cachedRes.status, 200);
    assert.equal(cachedRes.headers.get('content-encoding'), 'gzip');
    assert.equal(gunzipSync(Buffer.from(await cachedRes.arrayBuffer())).toString('utf8'), appJs);

    // Plain responses when gzip is not accepted / not advertised
    const plainJsRes = await app.request('http://127.0.0.1/assets/app.js', {
      headers: { 'accept-encoding': 'identity' },
    });
    assert.equal(plainJsRes.status, 200);
    assert.equal(plainJsRes.headers.get('content-encoding'), null);
    assert.equal(plainJsRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.match(plainJsRes.headers.get('vary') ?? '', /Accept-Encoding/i);
    assertSecurityHeaders(plainJsRes);
    assert.equal(await plainJsRes.text(), appJs);

    const plainCssRes = await app.request('http://127.0.0.1/assets/app.css');
    assert.equal(plainCssRes.status, 200);
    assert.equal(plainCssRes.headers.get('content-encoding'), null);
    assert.equal(await plainCssRes.text(), appCss);

    const plainHtmlRes = await app.request('http://127.0.0.1/');
    assert.equal(plainHtmlRes.status, 200);
    assert.equal(plainHtmlRes.headers.get('content-encoding'), null);
    assert.equal(plainHtmlRes.headers.get('cache-control'), 'no-cache');
    assert.equal(await plainHtmlRes.text(), indexHtml);

    // Small files below the gzip threshold stay uncompressed even when gzip is accepted
    const tinyRes = await app.request('http://127.0.0.1/assets/tiny.js', {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(tinyRes.status, 200);
    assert.equal(tinyRes.headers.get('content-encoding'), null);
    assert.equal(await tinyRes.text(), smallJs);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    db.close();
  }
});

test('Wave5 WP D1: modularized workspace routes remain fully functional', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'mod-admin', password: 'mod-admin-pass', role: 'super_admin' });
  const token = createUserApiToken(db, {
    userId: sa.id,
    name: 'mod-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app, relayBridge } = createApiApp({ db });
  const savedChatModelEnv = process.env.WB_CHAT_MODEL;
  const savedNewsModelEnv = process.env.WB_NEWS_MODEL;
  delete process.env.WB_CHAT_MODEL;
  delete process.env.WB_NEWS_MODEL;

  try {
    const seedRes = await app.request('http://127.0.0.1/api/onboarding/seed-demo', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
    });
    assert.equal(seedRes.status, 200);

    // workspace-learning.ts
    const learnRes = await app.request('http://127.0.0.1/api/learning', {
      headers: bearer(token.plainToken),
    });
    assert.equal(learnRes.status, 200);
    const learnBody = (await learnRes.json()) as { ok: boolean; days: Array<{ day: string }> };
    assert.equal(learnBody.ok, true);
    assert.equal(learnBody.days.length, 4);
    const day = learnBody.days[0]!.day;

    const progressRes = await app.request(
      `http://127.0.0.1/api/learning/${encodeURIComponent(day)}/progress`,
      {
        method: 'POST',
        headers: authHeaders(token.plainToken),
        body: JSON.stringify({ read: true, note: '模块拆分验证' }),
      }
    );
    assert.equal(progressRes.status, 200);

    const vaultRes = await app.request(
      `http://127.0.0.1/api/learning/${encodeURIComponent(day)}/vault`,
      { method: 'POST', headers: authHeaders(token.plainToken) }
    );
    assert.equal(vaultRes.status, 200);
    const vaultBody = (await vaultRes.json()) as { ok: boolean; note: { id: string } };
    assert.equal(vaultBody.ok, true);
    assert.ok(vaultBody.note.id);

    const retryRes = await app.request('http://127.0.0.1/api/learning/retry', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
    });
    assert.equal(retryRes.status, 200);
    const askRes = await app.request('http://127.0.0.1/api/learning/ask', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ day, question: '双活仲裁的核心作用是什么？' }),
    });
    assert.equal(askRes.status, 503);
    const askBody = (await askRes.json()) as { code: string };
    assert.equal(askBody.code, 'relay_offline');

    // workspace-news.ts
    const newsRes = await app.request('http://127.0.0.1/api/news', {
      headers: bearer(token.plainToken),
    });
    assert.equal(newsRes.status, 200);
    const newsBody = (await newsRes.json()) as { ok: boolean; items: Array<{ id: string }> };
    assert.equal(newsBody.ok, true);
    assert.equal(newsBody.items.length, 4);
    const newsId = newsBody.items[0]!.id;

    const newsDetailRes = await app.request(`http://127.0.0.1/api/news/${newsId}`, {
      headers: bearer(token.plainToken),
    });
    assert.equal(newsDetailRes.status, 200);

    const stateRes = await app.request(`http://127.0.0.1/api/news/${newsId}/state`, {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ favorite: true, read: true }),
    });
    assert.equal(stateRes.status, 200);

    const archiveRes = await app.request(`http://127.0.0.1/api/news/${newsId}/archive-note`, {
      method: 'POST',
      headers: authHeaders(token.plainToken),
    });
    assert.equal(archiveRes.status, 200);
    const archiveBody = (await archiveRes.json()) as { ok: boolean; note: { id: string } };
    assert.equal(archiveBody.ok, true);
    assert.ok(archiveBody.note.id);

    const refreshRes = await app.request('http://127.0.0.1/api/news/refresh', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
    });
    assert.equal(refreshRes.status, 200);
    const refreshBody = (await refreshRes.json()) as { ok: boolean };
    assert.equal(refreshBody.ok, true);

    const newsChatRes = await app.request(`http://127.0.0.1/api/news/${newsId}/chat`, {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ message: '这篇文章的核心结论是什么？' }),
    });
    assert.equal(newsChatRes.status, 503);

    // workspace-ai.ts
    const aiRes = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: bearer(token.plainToken),
    });
    assert.equal(aiRes.status, 200);
    const aiBody = (await aiRes.json()) as {
      ok: boolean;
      relayOnline: boolean;
      newsStats: { total: number; summarized: number };
      slots: { chat: { model: string }; news: { model: string } };
    };
    assert.equal(aiBody.ok, true);
    assert.equal(aiBody.relayOnline, false);
    assert.equal(aiBody.newsStats.total, 4);
    assert.equal(aiBody.newsStats.summarized, 4);
    assert.equal(aiBody.slots.chat.model, '');
    assert.equal(aiBody.slots.news.model, '');

    // Explicit server env configuration populates both slots.
    process.env.WB_CHAT_MODEL = 'env/chat-d1';
    process.env.WB_NEWS_MODEL = 'env/news-d1';
    const aiEnvRes = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: bearer(token.plainToken),
    });
    assert.equal(aiEnvRes.status, 200);
    const aiEnvBody = (await aiEnvRes.json()) as {
      slots: { chat: { model: string }; news: { model: string } };
    };
    assert.equal(aiEnvBody.slots.chat.model, 'env/chat-d1');
    assert.equal(aiEnvBody.slots.news.model, 'env/news-d1');
    delete process.env.WB_CHAT_MODEL;
    delete process.env.WB_NEWS_MODEL;

    const aiTestRes = await app.request('http://127.0.0.1/api/settings/ai/test', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ slot: 'chat' }),
    });
    assert.equal(aiTestRes.status, 503);

    // workspace-review.ts
    const today = new Date().toISOString().slice(0, 10);
    const startYmd = addDaysYmd(today, -7);
    const endYmd = addDaysYmd(today, 7);
    const reviewRes = await app.request('http://127.0.0.1/api/workspace/review-generate', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({ mode: 'weekly', startYmd, endYmd }),
    });
    assert.equal(reviewRes.status, 200);
    const reviewBody = (await reviewRes.json()) as {
      ok: boolean;
      source: string;
      markdown: string;
    };
    assert.equal(reviewBody.ok, true);
    assert.equal(reviewBody.source, 'template');
    assert.match(reviewBody.markdown, /周度复盘/);
    assert.equal(reviewBody.markdown.includes('保密标段底价与商务策略'), false);

    // workspace-portability.ts
    const exportRes = await app.request('http://127.0.0.1/api/workspace/export-markdown', {
      headers: bearer(token.plainToken),
    });
    assert.equal(exportRes.status, 200);
    const exportBody = (await exportRes.json()) as {
      ok: boolean;
      filename: string;
      markdown: string;
    };
    assert.equal(exportBody.ok, true);
    assert.match(exportBody.filename, /^workbench-export-\d{4}-\d{2}-\d{2}\.md$/);
    assert.match(exportBody.markdown, /# Personal Workbench 工作台导出/);

    const previewRes = await app.request('http://127.0.0.1/api/workspace/import-preview', {
      method: 'POST',
      headers: authHeaders(token.plainToken),
      body: JSON.stringify({
        format: 'json',
        rawText: JSON.stringify({
          projects: [{ name: '模块化导入项目', client: '测试客户' }],
        }),
      }),
    });
    assert.equal(previewRes.status, 200);
    const previewBody = (await previewRes.json()) as {
      ok: boolean;
      summary: { projects: number; duplicates: number };
    };
    assert.equal(previewBody.ok, true);
    assert.equal(previewBody.summary.projects, 1);
    assert.equal(previewBody.summary.duplicates, 0);
  } finally {
    if (savedChatModelEnv === undefined) delete process.env.WB_CHAT_MODEL;
    else process.env.WB_CHAT_MODEL = savedChatModelEnv;
    if (savedNewsModelEnv === undefined) delete process.env.WB_NEWS_MODEL;
    else process.env.WB_NEWS_MODEL = savedNewsModelEnv;
    relayBridge.close();
    db.close();
  }
});
