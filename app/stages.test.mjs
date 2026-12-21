import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEMPLATES, validateStages } from './stages.mjs';
import { extra } from './extra.mjs';
import { createApp } from './server.mjs';

const originalFetch = globalThis.fetch;
let savedUrl;
let savedToken;

function makeDb({ projects = [], settings = {}, inbox = [], revision = 1 } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE app_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO app_state (id, revision, data) VALUES (1, ?, ?)').run(
    revision,
    JSON.stringify({
      revision,
      projects,
      tasks: [],
      notes: [],
      events: [],
      inbox,
      settings,
    })
  );
  return db;
}

function readState(db) {
  const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
  return { revision: Number(row.revision), ...JSON.parse(row.data) };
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

async function callExtra(db, { method = 'GET', path = '/api/extra/chat', body = null, headers = {} } = {}) {
  const request = { method, headers };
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

function installHermesMock(replyFactory) {
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const parsed = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const entry = { url: String(url), headers: init.headers || {}, body: parsed };
    requests.push(entry);
    const content = typeof replyFactory === 'function' ? replyFactory(entry) : replyFactory;
    if (content instanceof Error) {
      return {
        ok: false,
        status: 500,
        json: async () => ({ error: { message: content.message } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
    };
  };
  return requests;
}

function allMessageText(requestEntry) {
  return requestEntry.body.messages.map(message => {
    if (typeof message.content === 'string') return message.content;
    if (Array.isArray(message.content)) {
      return message.content.map(part => part.text || '').join('\n');
    }
    return '';
  }).join('\n');
}

function makeInboxItem(overrides = {}) {
  const type = overrides.type || 'create_project';
  return {
    id: overrides.id || `ibx_${Math.random().toString(16).slice(2)}`,
    type,
    kind: type,
    suggestionType: type,
    title: overrides.title || '测试建议',
    summary: overrides.summary || '摘要',
    text: overrides.summary || '摘要',
    status: 'pending',
    editable: true,
    payload: overrides.payload || {},
    scopeProjectId: overrides.scopeProjectId || '',
    targetProjectId: overrides.targetProjectId || '',
    crossProject: Boolean(overrides.crossProject),
    requiresCrossProject: Boolean(overrides.crossProject),
    source: overrides.source || {
      kind: 'chat',
      label: '对话',
      projectId: overrides.scopeProjectId || '',
      projectName: '',
    },
    version: overrides.version || 1,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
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

test('SiYuan types are the only accepted business types', () => {
  assert.deepEqual(TEMPLATES, {
  "通用项目": [
    "立项",
    "执行",
    "阻塞",
    "收尾"
  ],
  "商务标书撰写": [
    "资格材料",
    "报价准备",
    "标书编制",
    "投标",
    "评标跟进",
    "结果"
  ],
  "学习考试": [
    "学习计划",
    "课程学习",
    "模考",
    "考试",
    "学习完成"
  ],
  "技术标书撰写": [
    "投标确认",
    "材料准备",
    "标书编制",
    "投标",
    "评标跟进",
    "结果"
  ],
  "💬 AI功能请求": [
    "需求确认",
    "功能实现",
    "部署验证",
    "交付"
  ],
  "客户方案交流": [
    "需求调研",
    "方案编制",
    "方案交流",
    "材料跟进",
    "报价跟进"
  ],
  "POC测试": [
    "需求确认",
    "环境准备",
    "测试验证",
    "结果沟通"
  ],
  "展厅讲解": [
    "预约排期",
    "需求确认",
    "讲解准备",
    "现场讲解",
    "讲解结束"
  ],
  "💅 润色": [
    "接收原稿",
    "润色",
    "交稿"
  ],
  "技术规格": [
    "调研",
    "规格编制",
    "评审",
    "清单交付"
  ],
  "总结": [
    "材料收集",
    "数据核对",
    "撰写",
    "提交"
  ]
});
  for (const type of ['售前项目','投标项目','方案交付','实施项目']) {
    assert.throws(()=>validateStages([{type}]),/invalid project type/);
  }
  assert.equal(validateStages([]), true);
  assert.equal(validateStages([{ id: 'legacy', name: 'old fixture' }]), true);
  assert.equal(validateStages([{ id: 'legacy', name: 'old fixture', type: '技术标书撰写' }]), true);
  assert.equal(validateStages([{ id: 'p1', type: '技术标书撰写', stage: '评标跟进' }]), true);
  assert.throws(() => validateStages([{ id: 'p1', type: '技术标书撰写', stage: '需求调研' }]), /invalid stage/);
  assert.throws(() => validateStages([{ id: 'p1', type: '未知类型', stage: '需求调研' }]), /invalid project type/);
});

test('POST /api/state rejects explicit illegal stage combinations with 400 and keeps legacy missing-stage fixtures compatible', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workdashboard-stages-'));
  let server;
  try {
    server = createApp(dir);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const post = async value => {
      const response = await originalFetch(`${base}/api/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      });
      const body = await response.json();
      return { status: response.status, body };
    };

    const invalid = await post({
      revision: 0,
      projects: [{ id: 'p1', name: 'Bad', type: '技术标书撰写', stage: '需求调研' }],
      tasks: [], notes: [], events: [], inbox: [], settings: {},
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.body.error.message, /invalid stage/);
    const afterInvalid = await (await originalFetch(`${base}/api/state`)).json();
    assert.equal(afterInvalid.revision, 0);
    assert.deepEqual(afterInvalid.projects, []);

    const legacy = await post({
      revision: 0,
      projects: [
        { id: 'old', name: 'Old fixture' },
        { id: 'typed', name: 'Typed no stage', type: '技术标书撰写' },
        { id: 'ok', name: 'Valid', type: '技术标书撰写', stage: '评标跟进' },
      ],
      tasks: [], notes: [], events: [], inbox: [], settings: { templates: { '技术标书撰写': ['需求调研'] } },
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.revision, 1);
    assert.equal(legacy.body.projects.length, 3);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('classify-stage rejects offline, invalid input, upstream errors and out-of-range replies without writing state', async () => {
  const db = makeDb({
    projects: [{ id: 'p1', name: 'SecretProject', type: '技术标书撰写', stage: '投标确认', progress: 'secret-progress' }],
  });
  const before = readState(db);

  const offline = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/classify-stage',
    body: { type: '技术标书撰写', text: '标书已提交，等待评标' },
  });
  assert.equal(offline.status, 503);
  assert.equal(offline.json.error.code, 'not_configured');

  process.env.HERMES_URL = 'http://127.0.0.1:9';
  process.env.HERMES_TOKEN = 'offline-test-token';
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('unexpected');
  };
  const badType = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/classify-stage',
    body: { type: '不存在', text: '内容' },
  });
  assert.equal(badType.status, 400);
  const emptyText = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/classify-stage',
    body: { type: '技术标书撰写', text: '   ' },
  });
  assert.equal(emptyText.status, 400);
  assert.equal(calls, 0);

  installHermesMock(new Error('upstream down'));
  const upstreamError = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/classify-stage',
    body: { type: '技术标书撰写', text: '标书已提交，等待评标' },
  });
  assert.equal(upstreamError.status, 502);
  assert.equal(upstreamError.json.error.code, 'upstream_error');

  installHermesMock({ stage: '需求调研' });
  const outOfRange = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/classify-stage',
    body: { type: '技术标书撰写', text: '标书已提交，等待评标' },
  });
  assert.equal(outOfRange.status, 502);
  assert.equal(outOfRange.json.error.code, 'upstream_error');

  installHermesMock('???');
  const malformed = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/classify-stage',
    body: { type: '技术标书撰写', text: '标书已提交，等待评标' },
  });
  assert.equal(malformed.status, 502);

  assert.deepEqual(readState(db), before);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS count FROM extra_chat_messages').get().count), 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS count FROM extra_materials').get().count), 0);
});

test('classify-stage uses real Hermes with only type, candidate stages and text and returns only type/stage/progress', async () => {
  const db = makeDb({
    projects: [{
      id: 'p1',
      name: 'SecretProject',
      client: 'SecretClient',
      type: '技术标书撰写',
      stage: '投标确认',
      progress: 'secret-progress',
    }],
    settings: { templates: { '技术标书撰写': ['需求调研'] } },
  });
  const before = readState(db);
  process.env.HERMES_URL = 'http://127.0.0.1:9';
  process.env.HERMES_TOKEN = 'offline-test-token';
  const requests = installHermesMock(entry => {
    const user = entry.body.messages[entry.body.messages.length - 1].content;
    const payload = JSON.parse(user);
    return { stage: payload.text.includes('未交') ? '标书编制' : '评标跟进' };
  });

  const submitted = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/classify-stage',
    body: { type: '技术标书撰写', text: '标书已提交，等待评标' },
  });
  assert.equal(submitted.status, 200);
  assert.deepEqual(submitted.json, {
    type: '技术标书撰写',
    stage: '评标跟进',
    progress: '标书已提交，等待评标',
  });
  assert.deepEqual(Object.keys(submitted.json).sort(), ['progress', 'stage', 'type']);
  assert.equal(requests.length, 1);

  const firstText = allMessageText(requests[0]);
  assert.match(firstText, /技术标书撰写/);
  for (const stage of TEMPLATES['技术标书撰写']) assert.match(firstText, new RegExp(stage));
  assert.match(firstText, /标书已提交，等待评标/);
  assert.doesNotMatch(firstText, /SecretProject|SecretClient|secret-progress/);
  assert.doesNotMatch(firstText, /客户方案交流/);

  const writing = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/classify-stage',
    body: { type: '技术标书撰写', text: '标书未交，仍在编写' },
  });
  assert.equal(writing.status, 200);
  assert.deepEqual(writing.json, {
    type: '技术标书撰写',
    stage: '标书编制',
    progress: '标书未交，仍在编写',
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(readState(db), before);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS count FROM extra_chat_messages').get().count), 0);
});

test('AI create_project/project_progress suggestions enforce target templates, keep progress text and do not write before confirmation', async () => {
  const db = makeDb({
    projects: [
      { id: 'p1', name: 'Alpha', type: '客户方案交流', stage: '需求调研', progress: 'old-alpha', nextStep: 'old-next' },
      { id: 'p2', name: 'Beta', type: '技术标书撰写', stage: '投标', progress: 'beta-secret-progress' },
    ],
  });
  process.env.HERMES_URL = 'http://127.0.0.1:9';
  process.env.HERMES_TOKEN = 'offline-test-token';
  const requests = installHermesMock({
    reply: '请确认这些建议',
    suggestions: [
      {
        type: 'create_project',
        name: 'NewBid',
        projectType: '技术标书撰写',
        stage: '标书编制',
        text: '正在编写标书',
      },
      {
        type: 'create_project',
        name: 'NoStage',
        projectType: '客户方案交流',
      },
      {
        type: 'create_project',
        name: 'BadStage',
        projectType: '技术标书撰写',
        stage: '需求调研',
      },
      {
        type: 'create_project',
        name: 'NoType',
        stage: '需求调研',
      },
      {
        type: 'project_progress',
        projectId: 'p1',
        stage: '方案交流',
        text: '正在和客户交流方案',
      },
      {
        type: 'project_progress',
        projectId: 'p1',
        stage: '评标跟进',
        progress: '错误阶段',
      },
      {
        type: 'project_progress',
        projectId: 'p1',
        progress: '仅更新进度',
      },
    ],
  });

  const sent = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/chat',
    body: { projectId: 'p1', message: '更新项目' },
  });
  assert.equal(sent.status, 200);
  assert.equal(requests.length, 1);
  const prompt = allMessageText(requests[0]);
  for (const [type, stages] of Object.entries(TEMPLATES)) {
    assert.match(prompt, new RegExp(type));
    for (const stage of stages) assert.match(prompt, new RegExp(stage));
  }
  assert.match(prompt, /不得.*第一/);
  assert.doesNotMatch(prompt, /Beta|beta-secret-progress/);

  const stateAfterChat = readState(db);
  assert.equal(stateAfterChat.projects.length, 2);
  assert.equal(stateAfterChat.projects.find(project => project.id === 'p1').progress, 'old-alpha');
  assert.equal(stateAfterChat.projects.find(project => project.id === 'p1').stage, '需求调研');
  assert.equal(stateAfterChat.inbox.length, 4);

  const newBid = stateAfterChat.inbox.find(item => item.type === 'create_project' && item.payload.name === 'NewBid');
  assert.ok(newBid);
  assert.equal(newBid.payload.type, '技术标书撰写');
  assert.equal(newBid.payload.stage, '标书编制');
  assert.equal(newBid.payload.progress, '正在编写标书');
  const noStage = stateAfterChat.inbox.find(item => item.type === 'create_project' && item.payload.name === 'NoStage');
  assert.ok(noStage);
  assert.equal(noStage.payload.stage, '');
  assert.equal(stateAfterChat.inbox.some(item => item.payload.name === 'BadStage' || item.payload.name === 'NoType'), false);

  const progressWithStage = stateAfterChat.inbox.find(item => item.type === 'project_progress' && item.payload.stage === '方案交流');
  assert.ok(progressWithStage);
  assert.equal(progressWithStage.payload.progress, '正在和客户交流方案');
  const progressOnly = stateAfterChat.inbox.find(item => item.type === 'project_progress' && !item.payload.stage);
  assert.ok(progressOnly);
  assert.equal(progressOnly.payload.progress, '仅更新进度');
  assert.equal(stateAfterChat.inbox.some(item => item.payload.progress === '错误阶段'), false);

  const revision = stateAfterChat.revision;
  const confirmedNew = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision, ids: [newBid.id] },
  });
  assert.equal(confirmedNew.status, 200);
  let state = readState(db);
  const created = state.projects.find(project => project.name === 'NewBid');
  assert.ok(created);
  assert.equal(created.type, '技术标书撰写');
  assert.equal(created.stage, '标书编制');
  assert.equal(created.progress, '正在编写标书');

  const confirmedProgress = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: state.revision, ids: [progressWithStage.id] },
  });
  assert.equal(confirmedProgress.status, 200);
  state = readState(db);
  const alpha = state.projects.find(project => project.id === 'p1');
  assert.equal(alpha.stage, '方案交流');
  assert.equal(alpha.progress, '正在和客户交流方案');
  assert.equal(alpha.nextStep, 'old-next');

  const revisionBeforeOnly = state.revision;
  const confirmedOnly = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: revisionBeforeOnly, ids: [progressOnly.id] },
  });
  assert.equal(confirmedOnly.status, 200);
  state = readState(db);
  assert.equal(state.projects.find(project => project.id === 'p1').stage, '方案交流');
  assert.equal(state.projects.find(project => project.id === 'p1').progress, '仅更新进度');
});

test('inbox edit and confirm reject illegal stage combinations without changing projects until valid confirmation', async () => {
  const db = makeDb({
    revision: 3,
    projects: [{ id: 'p1', name: 'Alpha', type: '技术规格', stage: '调研', progress: 'old', nextStep: 'old-next' }],
    inbox: [
      makeInboxItem({
        id: 'i-invalid-progress',
        type: 'project_progress',
        scopeProjectId: 'p1',
        payload: { projectId: 'p1', stage: '需求调研', progress: '非法阶段' },
      }),
      makeInboxItem({
        id: 'i-progress',
        type: 'project_progress',
        scopeProjectId: 'p1',
        payload: { projectId: 'p1', progress: '待编辑' },
      }),
      makeInboxItem({
        id: 'i-invalid-project',
        type: 'create_project',
        scopeProjectId: '',
        payload: { name: 'BadNew', type: '技术标书撰写', stage: '需求调研', progress: '描述' },
      }),
    ],
  });

  const rejectedConfirm = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 3, ids: ['i-invalid-progress'] },
  });
  assert.equal(rejectedConfirm.status, 400);
  assert.equal(rejectedConfirm.json.error.code, 'invalid_suggestion');
  let state = readState(db);
  assert.equal(state.projects.find(project => project.id === 'p1').stage, '调研');
  assert.equal(state.projects.find(project => project.id === 'p1').progress, 'old');

  const rejectedBadProject = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 3, ids: ['i-invalid-project'] },
  });
  assert.equal(rejectedBadProject.status, 400);
  state = readState(db);
  assert.equal(state.projects.some(project => project.name === 'BadNew'), false);

  const badEdit = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/update',
    body: {
      revision: 3,
      id: 'i-progress',
      payload: { projectId: 'p1', stage: '需求调研', progress: '非法编辑' },
    },
  });
  assert.equal(badEdit.status, 400);
  state = readState(db);
  assert.equal(state.projects.find(project => project.id === 'p1').progress, 'old');
  assert.equal(state.inbox.find(item => item.id === 'i-progress').payload.progress, '待编辑');

  const goodEdit = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/update',
    body: {
      revision: 3,
      id: 'i-progress',
      payload: { projectId: 'p1', stage: '评审', progress: '方案评审中' },
    },
  });
  assert.equal(goodEdit.status, 200);
  assert.equal(goodEdit.json.item.payload.stage, '评审');
  assert.equal(goodEdit.json.item.payload.progress, '方案评审中');
  state = readState(db);
  assert.equal(state.projects.find(project => project.id === 'p1').stage, '调研');
  assert.equal(state.projects.find(project => project.id === 'p1').progress, 'old');

  const confirmed = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: state.revision, ids: ['i-progress'], itemVersion: 2 },
  });
  assert.equal(confirmed.status, 200);
  state = readState(db);
  const alpha = state.projects.find(project => project.id === 'p1');
  assert.equal(alpha.stage, '评审');
  assert.equal(alpha.progress, '方案评审中');
  assert.equal(alpha.nextStep, 'old-next');
});
