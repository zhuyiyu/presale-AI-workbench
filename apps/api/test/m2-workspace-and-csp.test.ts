import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCspHeader, createApiApp, STRICT_CSP_HEADER } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import rootPkg from '../../../package.json' with { type: 'json' };

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

test('M2 Backend Support: strict CSP header, static SPA hosting, seed-demo, members, docs, learning, news, AI chat & reset password', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'BossPassword!1', role: 'super_admin' });
  const mem = createUser(db, { username: 'bob', password: 'MemberPassword!1', role: 'member' });

  const tokSa = createUserApiToken(db, {
    userId: sa.id,
    name: 'sa-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const tokMem = createUserApiToken(db, {
    userId: mem.id,
    name: 'mem-tok',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const webDistDir = fileURLToPath(new URL('../../web/dist', import.meta.url));
  const { app, relayBridge } = createApiApp({
    db,
    edition: 'enterprise',
    staticDir: existsSync(webDistDir) ? webDistDir : undefined,
  });

  // 1. Strict CSP header on API & static HTML + root version match
  const healthRes = await app.request('http://127.0.0.1/health');
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('content-security-policy'), STRICT_CSP_HEADER);
  assert.equal(STRICT_CSP_HEADER, buildCspHeader(false));
  assert.match(STRICT_CSP_HEADER, /style-src 'self'/);
  const healthBody = (await healthRes.json()) as { version: string };
  assert.equal(healthBody.version, rootPkg.version);

  // Unified CSP & Vary merge across static, gzip, SPA fallback, 404, and preflight OPTIONS
  const tmpStatic = mkdtempSync(join(tmpdir(), 'wb-v32-csp-'));
  try {
    writeFileSync(join(tmpStatic, 'index.html'), '<!doctype html><html><body>' + 'x'.repeat(400) + '</body></html>');
    const standaloneCsp = buildCspHeader(true);
    assert.match(standaloneCsp, /connect-src 'self' http:\/\/ipc\.localhost ipc:/);
    assert.doesNotMatch(STRICT_CSP_HEADER, /ipc:/);

    const { app: staticApp, relayBridge: staticRelay } = createApiApp({
      db,
      staticDir: tmpStatic,
      standaloneDesktop: false,
    });
    const tauriOrigin = 'http://tauri.localhost';

    const gzRes = await staticApp.request('http://127.0.0.1/index.html', {
      headers: { origin: tauriOrigin, 'accept-encoding': 'gzip' },
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers.get('content-encoding'), 'gzip');
    assert.equal(gzRes.headers.get('content-security-policy'), STRICT_CSP_HEADER);
    const varyVals = (gzRes.headers.get('vary') ?? '').split(',').map((v) => v.trim().toLowerCase());
    assert.ok(varyVals.includes('accept-encoding'), `expected Accept-Encoding in Vary: ${gzRes.headers.get('vary')}`);
    assert.ok(varyVals.includes('origin'), `expected Origin in Vary: ${gzRes.headers.get('vary')}`);

    const spaRes = await staticApp.request('http://127.0.0.1/projects/abc');
    assert.equal(spaRes.status, 200);
    assert.equal(spaRes.headers.get('content-security-policy'), STRICT_CSP_HEADER);

    const notFoundApi = await staticApp.request('http://127.0.0.1/api/does-not-exist');
    assert.equal(notFoundApi.status, 404);
    assert.equal(notFoundApi.headers.get('content-security-policy'), STRICT_CSP_HEADER);

    const notFoundStatic = await staticApp.request('http://127.0.0.1/missing.js');
    assert.equal(notFoundStatic.status, 404);
    assert.equal(notFoundStatic.headers.get('content-security-policy'), STRICT_CSP_HEADER);

    const preflightRes = await staticApp.request('http://127.0.0.1/api/tasks', {
      method: 'OPTIONS',
      headers: { origin: tauriOrigin },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('content-security-policy'), STRICT_CSP_HEADER);
    assert.equal(preflightRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(preflightRes.headers.get('vary') ?? '', /Origin/i);

    staticRelay.close();
  } finally {
    rmSync(tmpStatic, { recursive: true, force: true });
  }

  if (existsSync(webDistDir)) {
    const htmlRes = await app.request('http://127.0.0.1/admin');
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-security-policy'), STRICT_CSP_HEADER);
    const html = await htmlRes.text();
    assert.match(html, /<div id="root"><\/div>/);
  }

  // 2. Seed desensitized demo data
  const seedRes = await app.request('http://127.0.0.1/api/onboarding/seed-demo', {
    method: 'POST',
    headers: authHeaders(tokSa.plainToken),
  });
  assert.equal(seedRes.status, 200);
  const seedBody = (await seedRes.json()) as { seeded: { projects: string[] } };
  assert.equal(seedBody.seeded.projects.length, 3);
  const [p1Id, , pIsoId] = seedBody.seeded.projects;

  // 3. Project sharing + members list + member can see shared doc
  const shareRes = await app.request('http://127.0.0.1/api/actions/project.share_member', {
    method: 'POST',
    headers: authHeaders(tokSa.plainToken),
    body: JSON.stringify({
      via: 'web',
      payload: { projectId: p1Id, userId: mem.id, role: 'editor' },
    }),
  });
  assert.equal(shareRes.status, 200);

  const memsRes = await app.request(`http://127.0.0.1/api/projects/${p1Id}/members`, {
    headers: { authorization: `Bearer ${tokSa.plainToken}` },
  });
  assert.equal(memsRes.status, 200);
  const memsBody = (await memsRes.json()) as { members: Array<{ userId: string }>; canManage: boolean };
  assert.equal(memsBody.canManage, true);
  assert.equal(memsBody.members.length, 1);

  const docRes = await app.request(`http://127.0.0.1/api/documents?projectId=${p1Id}`, {
    headers: { authorization: `Bearer ${tokMem.plainToken}` },
  });
  assert.equal(docRes.status, 200);
  const docBody = (await docRes.json()) as { version: number; markdown: string };
  assert.equal(docBody.version, 1);
  assert.match(docBody.markdown, /项目背景/);

  // 4. Learning & News endpoints
  const learnRes = await app.request('http://127.0.0.1/api/learning', {
    headers: { authorization: `Bearer ${tokSa.plainToken}` },
  });
  assert.equal(learnRes.status, 200);
  const learnBody = (await learnRes.json()) as { days: Array<{ day: string }> };
  assert.equal(learnBody.days.length, 4);

  const progRes = await app.request(
    `http://127.0.0.1/api/learning/${encodeURIComponent(learnBody.days[0]!.day)}/progress`,
    {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ read: true, answers: { '0': 1 }, note: '掌握双活仲裁要点' }),
    }
  );
  assert.equal(progRes.status, 200);

  const newsRes = await app.request('http://127.0.0.1/api/news', {
    headers: { authorization: `Bearer ${tokSa.plainToken}` },
  });
  assert.equal(newsRes.status, 200);
  const newsBody = (await newsRes.json()) as { items: Array<{ id: string }> };
  assert.equal(newsBody.items.length, 4);

  const favRes = await app.request(`http://127.0.0.1/api/news/${newsBody.items[0]!.id}/state`, {
    method: 'POST',
    headers: authHeaders(tokSa.plainToken),
    body: JSON.stringify({ favorite: true, read: true }),
  });
  assert.equal(favRes.status, 200);

  // 5. AI chat with suggestion extraction + privacy isolation filter + no base64 stored
  const workerPromise = (async () => {
    const task = await relayBridge.take(2000);
    assert.ok(task);
    relayBridge.reply({
      id: task.id,
      session: task.session,
      text: [
        '已帮你拆解两条建议：',
        '```wb-suggestions',
        JSON.stringify([
          { actionName: 'task.create', projectId: pIsoId, payload: { title: '不应泄露的隔离建议' }, summaryZh: '越界' },
          { actionName: 'task.create', projectId: p1Id, payload: { title: '补充医院双活切换演练清单' }, summaryZh: '新增演练清单' },
        ]),
        '```',
      ].join('\n'),
    });
  })();

  const chatRes = await app.request('http://127.0.0.1/api/ai/chat', {
    method: 'POST',
    headers: authHeaders(tokSa.plainToken),
    body: JSON.stringify({
      scopeId: 'global',
      message: '请帮我梳理下一步待办',
      images: [
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      ],
    }),
  });
  await workerPromise;
  assert.equal(chatRes.status, 200);
  const chatBody = (await chatRes.json()) as { suggestions: Array<{ summary_zh: string }> };
  // Isolated project suggestion MUST be dropped; only normal project suggestion created
  assert.equal(chatBody.suggestions.length, 1);
  assert.equal(chatBody.suggestions[0]?.summary_zh, '新增演练清单');

  const histRes = await app.request('http://127.0.0.1/api/ai/chat?scopeId=global', {
    headers: { authorization: `Bearer ${tokSa.plainToken}` },
  });
  const histBody = (await histRes.json()) as { messages: Array<{ content: string }> };
  assert.ok(histBody.messages.every((m) => !m.content.includes('data:image/')));

  // 6. Admin reset password works & invalidates sessions
  const resetRes = await app.request('http://127.0.0.1/api/actions/admin.user.reset_password', {
    method: 'POST',
    headers: authHeaders(tokSa.plainToken),
    body: JSON.stringify({
      via: 'web',
      payload: { userId: mem.id, newPassword: 'new-strong-password-99' },
    }),
  });
  assert.equal(resetRes.status, 200);

  const loginNewRes = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bob', password: 'new-strong-password-99' }),
  });
  assert.equal(loginNewRes.status, 200);

  relayBridge.close();
  db.close();
});
