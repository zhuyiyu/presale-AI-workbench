import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { extra } from './extra.mjs';

const originalFetch = globalThis.fetch;
let savedUrl;
let savedToken;

function makeDb(projects = []) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE app_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO app_state (id, revision, data) VALUES (1, 1, ?)').run(
    JSON.stringify({
      revision: 1,
      projects,
      tasks: [],
      notes: [],
      events: [],
      inbox: [],
      settings: {},
    })
  );
  return db;
}

function makeResponse() {
  return {
    statusCode: null,
    headers: {},
    body: '',
    writableEnded: false,
    headersSent: false,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(headers)) {
        this.headers[String(name).toLowerCase()] = value;
      }
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.writableEnded = true;
    },
  };
}

async function callExtra(db, { method = 'GET', path = '/api/extra/chat', body = null } = {}) {
  const request = { method, headers: {} };
  const response = makeResponse();
  const url = new URL(path, 'http://localhost');
  await extra(request, response, db, body, url);
  return {
    status: response.statusCode,
    headers: response.headers,
    body: response.body,
    json: response.body ? JSON.parse(response.body) : null,
  };
}

test.beforeEach(() => {
  savedUrl = process.env.HERMES_URL;
  savedToken = process.env.HERMES_TOKEN;
  delete process.env.HERMES_URL;
  delete process.env.HERMES_TOKEN;
  globalThis.fetch = async () => {
    throw new Error('unexpected external fetch');
  };
});

test.afterEach(() => {
  if (savedUrl === undefined) delete process.env.HERMES_URL;
  else process.env.HERMES_URL = savedUrl;
  if (savedToken === undefined) delete process.env.HERMES_TOKEN;
  else process.env.HERMES_TOKEN = savedToken;
  globalThis.fetch = originalFetch;
});

test('GET reports unconfigured and isolates history by project and global scope', async () => {
  const db = makeDb([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }]);

  const initial = await callExtra(db, { path: '/api/extra/chat?projectId=' });
  assert.equal(initial.status, 200);
  assert.equal(initial.json.configured, false);
  assert.deepEqual(initial.json.messages, []);

  db.prepare(
    'INSERT INTO extra_chat_messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)'
  ).run('p1', 'user', 'p1 question', '2026-01-01T00:00:00.000Z');
  db.prepare(
    'INSERT INTO extra_chat_messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)'
  ).run('p1', 'assistant', 'p1 answer', '2026-01-01T00:00:01.000Z');
  db.prepare(
    'INSERT INTO extra_chat_messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)'
  ).run('p2', 'user', 'p2 question', '2026-01-01T00:00:02.000Z');
  db.prepare(
    'INSERT INTO extra_chat_messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)'
  ).run('', 'user', 'global question', '2026-01-01T00:00:03.000Z');

  const p1 = await callExtra(db, { path: '/api/extra/chat?projectId=p1' });
  assert.equal(p1.status, 200);
  assert.deepEqual(p1.json.messages.map(item => [item.role, item.content]), [
    ['user', 'p1 question'],
    ['assistant', 'p1 answer'],
  ]);

  const p2 = await callExtra(db, { path: '/api/extra/chat?projectId=p2' });
  assert.equal(p2.status, 200);
  assert.deepEqual(p2.json.messages.map(item => [item.role, item.content]), [
    ['user', 'p2 question'],
  ]);

  const globalScope = await callExtra(db, { path: '/api/extra/chat?projectId=' });
  assert.equal(globalScope.status, 200);
  assert.deepEqual(globalScope.json.messages.map(item => [item.role, item.content]), [
    ['user', 'global question'],
  ]);
});

test('POST returns 503 when unconfigured without storing or calling upstream', async () => {
  const db = makeDb([{ id: 'p1', name: 'One' }]);

  const result = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: 'hello' },
  });
  assert.equal(result.status, 503);
  assert.equal(result.json.error.code, 'not_configured');
  assert.equal(result.body.includes('HERMES'), false);
  const count = db.prepare('SELECT COUNT(*) AS count FROM extra_chat_messages').get();
  assert.equal(Number(count.count), 0);
});

test('POST rejects a missing project before upstream and never leaks configuration', async () => {
  process.env.HERMES_URL = 'http://127.0.0.1:9';
  process.env.HERMES_TOKEN = 'test-secret-token';
  const db = makeDb([{ id: 'p1', name: 'One' }]);

  const result = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'missing', message: 'hello' },
  });
  assert.equal(result.status, 400);
  assert.equal(result.json.error.message, 'project does not exist');
  assert.equal(result.body.includes('test-secret-token'), false);
  assert.equal(result.body.includes('127.0.0.1'), false);
  const count = db.prepare('SELECT COUNT(*) AS count FROM extra_chat_messages').get();
  assert.equal(Number(count.count), 0);

  const getResult = await callExtra(db, { path: '/api/extra/chat?projectId=missing' });
  assert.equal(getResult.status, 400);
  assert.equal(getResult.json.error.message, 'project does not exist');
});

test('POST /api/extra/chat accepts images and text files, allows empty message, and keeps history compact', async () => {
  process.env.HERMES_URL = 'http://127.0.0.1:18999';
  process.env.HERMES_TOKEN = 'test-chat-attach-token-1234567890';
  const db = makeDb([{ id: 'p1', name: 'Alpha' }]);
  const captured = [];
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2d8AAAAASUVORK5CYII=';

  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    captured.push({ url, body });
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: JSON.stringify({ reply: `收到第 ${captured.length} 轮`, suggestions: [] }) } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const first = await callExtra(db, {
    method: 'POST',
    body: {
      projectId: 'p1',
      message: '',
      images: [{ name: 'clip-1.png', dataUrl: tinyPng }],
      files: [{ name: 'notes.md', content: 'UNIQUE_FILE_BODY_MARKER_98765\n第一条待办' }],
    },
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.reply, '收到第 1 轮');
  assert.deepEqual(first.json.attachments, {
    images: [{ name: 'clip-1.png' }],
    files: [{ name: 'notes.md', chars: 35 }],
  });

  // Upstream receives multimodal parts + file body
  const firstUserMsg = captured[0].body.messages[captured[0].body.messages.length - 1];
  assert.ok(Array.isArray(firstUserMsg.content));
  assert.equal(firstUserMsg.content[0].type, 'text');
  assert.match(firstUserMsg.content[0].text, /notes\.md/);
  assert.match(firstUserMsg.content[0].text, /UNIQUE_FILE_BODY_MARKER_98765/);
  assert.equal(firstUserMsg.content[1].type, 'image_url');
  assert.equal(firstUserMsg.content[1].image_url.url, tinyPng);

  // Persisted history stores compact summary only (no base64, no full file body)
  const historyRows = db.prepare('SELECT role, content FROM extra_chat_messages WHERE project_id = ? ORDER BY id ASC').all('p1');
  assert.equal(historyRows.length, 2);
  assert.match(historyRows[0].content, /\[附件\]/);
  assert.match(historyRows[0].content, /clip-1\.png/);
  assert.match(historyRows[0].content, /notes\.md/);
  assert.equal(historyRows[0].content.includes('iVBORw0KGgo'), false);
  assert.equal(historyRows[0].content.includes('UNIQUE_FILE_BODY_MARKER_98765'), false);

  // Follow-up turn must NOT replay base64 or full file body in history
  const second = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '继续说说' },
  });
  assert.equal(second.status, 200);
  const secondMessagesJson = JSON.stringify(captured[1].body.messages);
  assert.equal(secondMessagesJson.includes('iVBORw0KGgo'), false);
  assert.equal(secondMessagesJson.includes('UNIQUE_FILE_BODY_MARKER_98765'), false);

  // Validation checks
  const badEmpty = await callExtra(db, { method: 'POST', body: { projectId: 'p1', message: '   ' } });
  assert.equal(badEmpty.status, 400);

  const badTooManyFiles = await callExtra(db, {
    method: 'POST',
    body: {
      projectId: 'p1',
      files: Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, content: 'abc' })),
    },
  });
  assert.equal(badTooManyFiles.status, 400);

  const badHugeFile = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', files: [{ name: 'big.txt', content: 'a'.repeat(30001) }] },
  });
  assert.equal(badHugeFile.status, 400);
});
