import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './server.mjs';

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function close(server) {
  await new Promise(resolve => server.close(resolve));
}

async function withApp(fn, { setup } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'workdashboard-test-'));
  const cleanups = [];
  try {
    if (setup) setup(dir);
    const server = createApp(dir);
    cleanups.push(() => close(server));
    const port = await listen(server);
    const base = `http://127.0.0.1:${port}`;
    await fn({ dir, port, base, server });
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch { /* best effort */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function jsonRequest(base, path, options = {}) {
  const response = await fetch(base + path, options);
  const text = await response.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = text; }
  }
  return { status: response.status, headers: response.headers, body };
}

function postJson(base, path, value, extraHeaders = {}) {
  return jsonRequest(base, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(value),
  });
}

function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

test('health, security headers, Host and Origin restrictions', async () => {
  await withApp(async ({ port, base }) => {
    const health = await jsonRequest(base, '/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, { ok: true });
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(health.headers.get('content-security-policy'));

    const badHost = await rawRequest(port, '/health', { headers: { Host: 'evil.example' } });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.headers['cache-control'], 'no-store');
    const localhostHost = await rawRequest(port, '/health', {
      headers: { Host: `localhost:${port}` },
    });
    assert.equal(localhostHost.status, 200);
    const prevAllowed = process.env.WB_ALLOWED_HOSTS;
    process.env.WB_ALLOWED_HOSTS = 'localhost,127.0.0.1,workbench.example.com';
    try {
      const customHost = await rawRequest(port, '/health', {
        headers: { Host: 'workbench.example.com:8080' },
      });
      assert.equal(customHost.status, 200);
    } finally {
      if (prevAllowed === undefined) delete process.env.WB_ALLOWED_HOSTS;
      else process.env.WB_ALLOWED_HOSTS = prevAllowed;
    }

    const state = { revision: 0, projects: [], tasks: [], notes: [], events: [], inbox: [], settings: {} };
    const crossOrigin = await postJson(base, '/api/state', state, { Origin: 'https://evil.example' });
    assert.equal(crossOrigin.status, 403);
    const nullOrigin = await postJson(base, '/api/state', state, { Origin: 'null' });
    assert.equal(nullOrigin.status, 403);
    const crossSiteFetch = await postJson(base, '/api/state', state, { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(crossSiteFetch.status, 403);
    const otherHost = await postJson(base, '/api/state', state, {
      Origin: `http://localhost:${port}`,
    });
    assert.equal(otherHost.status, 403);
    assert.equal((await postJson(base, '/api/state', state, {Origin: `http://127.0.0.1:${port+1}`})).status, 403);
    const allowedOrigin = await postJson(base, '/api/state', state, { Origin: base });
    assert.equal(allowedOrigin.status, 200);
  });
});

test('GET and POST /api/state use full-state optimistic locking and SQLite persistence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workdashboard-state-'));
  let server;
  try {
    server = createApp(dir);
    let port = await listen(server);
    let base = `http://127.0.0.1:${port}`;

    const initial = await jsonRequest(base, '/api/state');
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, {
      revision: 0,
      projects: [],
      tasks: [],
      notes: [],
      events: [],
      inbox: [],
      settings: {},
    });

    const next = {
      revision: 0,
      projects: [{ id: 'p1', name: 'Alpha' }],
      tasks: [{ id: 't1', projectId: 'p1', title: 'Draft' }],
      notes: [{ id: 'n1', text: 'note' }],
      events: [{ id: 'e1', type: 'created' }],
      inbox: [{ id: 'i1', text: 'idea' }],
      settings: { theme: 'dark', compact: true },
    };
    const saved = await postJson(base, '/api/state', next);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, { ...next, revision: 1 });

    const stale = await postJson(base, '/api/state', { ...next, revision: 0, projects: [] });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'conflict');

    const current = await jsonRequest(base, '/api/state');
    assert.deepEqual(current.body, { ...next, revision: 1 });

    const second = await postJson(base, '/api/state', {
      revision: 1,
      projects: next.projects,
      tasks: next.tasks,
      notes: [],
      events: [],
      inbox: [],
      settings: { theme: 'light' },
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.revision, 2);
    assert.deepEqual(second.body.notes, []);

    const invalid = await postJson(base, '/api/state', { revision: 2, projects: 'not-an-array' });
    assert.equal(invalid.status, 400);
    const invalidRevision = await postJson(base, '/api/state', next);
    assert.equal(invalidRevision.status, 409);

    await close(server);
    server = createApp(dir);
    port = await listen(server);
    base = `http://127.0.0.1:${port}`;
    const restored = await jsonRequest(base, '/api/state');
    assert.equal(restored.status, 200);
    assert.deepEqual(restored.body, second.body);
  } finally {
    if (server) {
      try { await close(server); } catch { /* already closed */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('state API requires JSON and enforces the body size limit', async () => {
  await withApp(async ({ base }) => {
    const plain = await fetch(base + '/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ revision: 0 }),
    });
    assert.equal(plain.status, 415);

    const missingType = await jsonRequest(base, '/api/state', {
      method: 'POST',
      body: '{}',
      headers: { 'Content-Type': '' },
    });
    assert.equal(missingType.status, 415);

    const malformed = await jsonRequest(base, '/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(malformed.status, 400);

    const huge = JSON.stringify({
      revision: 0,
      notes: [{ id: 'n1', text: 'x'.repeat(1024 * 1024 + 100) }],
    });
    const tooLarge = await jsonRequest(base, '/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: huge,
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.error.code, 'payload_too_large');

    // /api/extra/chat allows payloads over 1 MiB (up to 5 MiB) for multimodal attachments
    const chatOver1M = JSON.stringify({
      projectId: '',
      message: '',
      images: ['data:image/png;base64,' + 'A'.repeat(1_200_000)],
    });
    const extraRes = await jsonRequest(base, '/api/extra/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: chatOver1M,
    });
    assert.notEqual(extraRes.status, 413);
  });
});

test('static files are served only from the public whitelist', async () => {
  await withApp(async ({ base }) => {
    for (const name of ['index.html', 'app.js', 'style.css', 'apps.js', 'extras.js']) {
      const response = await jsonRequest(base, `/${name}`);
      assert.equal(response.status, 200, name);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      if (name.endsWith('.html')) assert.match(response.headers.get('content-type'), /text\/html/);
      if (name.endsWith('.css')) assert.match(response.headers.get('content-type'), /text\/css/);
      if (name.endsWith('.js')) assert.match(response.headers.get('content-type'), /javascript/);
    }
    for (const hidden of ['/secret.txt', '/public/index.html', '/server.mjs', '/extra.js']) {
      const response = await jsonRequest(base, hidden);
      assert.equal(response.status, 404, hidden);
    }
    const root = await fetch(base + '/');
  assert.equal(root.status, 200);
  assert.equal(await root.text(), await (await fetch(base + '/index.html')).text());
  const head = await fetch(base + '/index.html', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }, {
    setup(dir) {
      const publicDir = join(dir, 'public');
      mkdirSync(publicDir, { recursive: true });
      const files = {
        'index.html': '<!doctype html><title>Work</title>',
        'app.js': 'console.log("app")',
        'style.css': 'body { color: #111; }',
        'apps.js': 'window.DEFAULT_APPS = [];',
        'extras.js': 'export const extras = true;',
        'secret.txt': 'do not serve',
      };
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(publicDir, name), content);
      }
    },
  });
});

test('document API validates ownership, stores versions, and rejects stale writes', async () => {
  await withApp(async ({ base }) => {
    const seed = {
      revision: 0,
      projects: [{ id: 'p1', name: 'Alpha' }, { id: 'p2', name: 'Beta' }],
      tasks: [
        { id: 't1', projectId: 'p1', title: 'Task 1' },
        { id: 't2', pid: 'p2', title: 'Task 2' },
      ],
      notes: [],
      events: [],
      inbox: [],
      settings: {},
    };
    assert.equal((await postJson(base, '/api/state', seed)).status, 200);

    const empty = await jsonRequest(base, '/api/doc?projectId=p1&taskId=t1');
    assert.equal(empty.status, 200);
    assert.equal((await jsonRequest(base, '/api/doc?projectId=p2&taskId=t1')).status, 400);
    assert.deepEqual(empty.body, { markdown: '', version: 0, history: [] });

    const missingProjectParam = await jsonRequest(base, '/api/doc?taskId=t1');
    assert.equal(missingProjectParam.status, 400);

    const unknownProject = await postJson(base, '/api/doc', {
      projectId: 'p9', taskId: '', markdown: 'x', baseVersion: 0,
    });
    assert.equal(unknownProject.status, 400);

    const unknownTask = await postJson(base, '/api/doc', {
      projectId: 'p1', taskId: 't9', markdown: 'x', baseVersion: 0,
    });
    assert.equal(unknownTask.status, 400);

    const wrongTaskProject = await postJson(base, '/api/doc', {
      projectId: 'p1', taskId: 't2', markdown: 'x', baseVersion: 0,
    });
    assert.equal(wrongTaskProject.status, 400);

    const badBody = await postJson(base, '/api/doc', {
      projectId: 'p1', taskId: 't1', markdown: 123, baseVersion: 0,
    });
    assert.equal(badBody.status, 400);

    const first = await postJson(base, '/api/doc', {
      projectId: 'p1', taskId: 't1', markdown: '# Draft', baseVersion: 0,
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.version, 1);
    assert.equal(first.body.markdown, '# Draft');
    assert.deepEqual(first.body.history, [{ version: 1, markdown: '# Draft' }]);

    const stale = await postJson(base, '/api/doc', {
      projectId: 'p1', taskId: 't1', markdown: 'stale edit', baseVersion: 0,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'conflict');

    const second = await postJson(base, '/api/doc', {
      projectId: 'p1', taskId: 't1', markdown: '# Final', baseVersion: 1,
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.version, 2);
    assert.deepEqual(second.body.history, [
      { version: 2, markdown: '# Final' },
      { version: 1, markdown: '# Draft' },
    ]);

    const projectDoc = await postJson(base, '/api/doc', {
      projectId: 'p1', markdown: 'project-level', baseVersion: 0,
    });
    assert.equal(projectDoc.status, 200);
    assert.equal(projectDoc.body.version, 1);
    const projectDocRead = await jsonRequest(base, '/api/doc?projectId=p1');
    assert.equal(projectDocRead.body.markdown, 'project-level');
    const taskDocRead = await jsonRequest(base, '/api/doc?projectId=p1&taskId=t1');
    assert.equal(taskDocRead.body.markdown, '# Final');
    assert.equal(taskDocRead.body.version, 2);
    assert.equal(taskDocRead.body.history.length, 2);
  });
});

test('documents persist in SQLite across server restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workdashboard-doc-persist-'));
  let server;
  try {
    server = createApp(dir);
    let port = await listen(server);
    let base = `http://127.0.0.1:${port}`;
    await postJson(base, '/api/state', {
      revision: 0,
      projects: [{ id: 'p1', name: 'Alpha' }],
      tasks: [{ id: 't1', projectId: 'p1', title: 'Task' }],
      notes: [], events: [], inbox: [], settings: {},
    });
    const written = await postJson(base, '/api/doc', {
      projectId: 'p1', taskId: 't1', markdown: 'persisted', baseVersion: 0,
    });
    assert.equal(written.status, 200);

    await close(server);
    server = createApp(dir);
    port = await listen(server);
    base = `http://127.0.0.1:${port}`;
    const read = await jsonRequest(base, '/api/doc?projectId=p1&taskId=t1');
    assert.equal(read.status, 200);
    assert.equal(read.body.version, 1);
    assert.equal(read.body.markdown, 'persisted');
    assert.deepEqual(read.body.history, [{ version: 1, markdown: 'persisted' }]);
  } finally {
    if (server) {
      try { await close(server); } catch { /* already closed */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
