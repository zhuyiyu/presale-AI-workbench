import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { extra } from './extra.mjs';

const originalFetch = globalThis.fetch;
let savedUrl;
let savedToken;

function makeDb({
  projects = [],
  tasks = [],
  notes = [],
  events = [],
  inbox = [],
  settings = {},
  revision = 1,
  docs = [],
} = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE app_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE document_versions (
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      markdown TEXT NOT NULL,
      PRIMARY KEY (project_id, task_id, version)
    );
  `);
  db.prepare('INSERT INTO app_state (id, revision, data) VALUES (1, ?, ?)').run(
    revision,
    JSON.stringify({ revision, projects, tasks, notes, events, inbox, settings })
  );
  const insertDoc = db.prepare(
    'INSERT INTO document_versions (project_id, task_id, version, markdown) VALUES (?, ?, ?, ?)'
  );
  for (const doc of docs) insertDoc.run(doc.projectId, doc.taskId || '', doc.version || 1, doc.markdown || '');
  return db;
}

function readState(db) {
  const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
  return { revision: Number(row.revision), ...JSON.parse(row.data) };
}

function writeState(db, state) {
  db.prepare('UPDATE app_state SET revision = ?, data = ? WHERE id = 1').run(
    Number(state.revision),
    JSON.stringify({ ...state, revision: Number(state.revision) })
  );
}

function makeResponse() {
  return {
    statusCode: null,
    headers: {},
    body: '',
    writableEnded: false,
    headersSent: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(headers)) this.headers[String(name).toLowerCase()] = value;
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
      return { ok: false, status: 500, json: async () => ({ error: { message: content.message } }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
    };
  };
  return requests;
}

function systemText(requestEntry) {
  return requestEntry.body.messages
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n');
}

function makeInboxItem(overrides = {}) {
  const type = overrides.type || 'project_progress';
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
    source: overrides.source || { kind: 'chat', label: '对话', projectId: overrides.scopeProjectId || '', projectName: '' },
    version: overrides.version || 1,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
  };
}

test.beforeEach(() => {
  savedUrl = process.env.HERMES_URL;
  savedToken = process.env.HERMES_TOKEN;
  process.env.HERMES_URL = 'http://127.0.0.1:9';
  process.env.HERMES_TOKEN = 'offline-test-token';
  globalThis.fetch = async () => { throw new Error('unexpected external fetch'); };
});

test.afterEach(() => {
  if (savedUrl === undefined) delete process.env.HERMES_URL;
  else process.env.HERMES_URL = savedUrl;
  if (savedToken === undefined) delete process.env.HERMES_TOKEN;
  else process.env.HERMES_TOKEN = savedToken;
  globalThis.fetch = originalFetch;
});

test('global chat enforces numeric mention boundaries, omits sensitive fields/docs/notes, and blocks privacy-isolated projects', async () => {
  const db = makeDb({
    projects: [
      {
        id: 'p75', num: 123, name: 'paper75 Paper Alpha', client: '客户甲敏感', owner: '负责人甲敏感',
        type: '技术标书撰写', stage: '标书编制', progress: 'alpha-progress-info', nextStep: 'alpha-next-info',
        followUp: '2026-12-29', due: '2026-12-28', bidDue: '2026-12-27', priority: '高', risk: '高',
      },
      {
        id: 'p750', num: 75, name: 'paper750 Paper Beta', client: '客户乙绝密', owner: '负责人乙绝密',
        type: '技术标书撰写', stage: '投标', progress: 'beta-progress-info', nextStep: 'beta-next-info',
      },
      {
        id: 'p76', num: 76, name: 'Gamma 项目', client: '客户丙敏感', owner: '负责人丙敏感',
        type: '客户方案交流', stage: '需求调研', progress: 'gamma-progress-info', nextStep: 'gamma-next-info',
      },
      {
        id: 'p77', num: 77, name: 'OtherPrivateProject', client: '其他客户秘密', owner: '其他负责人秘密',
        type: '总结', stage: '材料收集', progress: 'other-progress-secret', nextStep: 'other-next-secret',
        aiScopePolicy: { forbidCrossProject: true, excludeFromGlobalAi: true },
      },
    ],
    tasks: [
      { id: 't75', projectId: 'p75', title: 'AlphaTaskVisible', module: '技术', status: 'todo' },
      { id: 't76', projectId: 'p76', title: 'GammaTaskVisible', status: 'todo' },
      { id: 't77', projectId: 'p77', title: 'OtherTaskSecret', status: 'todo' },
    ],
    notes: [
      { id: 'n75', projectId: 'p75', text: 'alpha-note-secret', category: '客户沟通' },
      { id: 'n77', projectId: 'p77', text: 'other-note-secret', category: '客户沟通' },
      { id: 'ng', projectId: '', text: 'global-note-' + 'ok', category: '其他' },
    ],
    docs: [
      { projectId: 'p75', taskId: '', version: 1, markdown: 'alpha-doc-secret' },
      { projectId: 'p76', taskId: '', version: 1, markdown: 'gamma-doc-secret' },
      { projectId: 'p77', taskId: '', version: 1, markdown: 'other-doc-secret' },
    ],
  });
  const requests = installHermesMock({ reply: '收到', suggestions: [] });

  const response = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '请更新 paper#75 和 #76的进展，另外 Gamma 项目也跟进一下，项目文档无记录则答“无”' },
  });
  assert.equal(response.status, 200);
  assert.equal(requests.length, 1);
  const system = systemText(requests[0]);
  const ctxMatch = system.match(/受控上下文（唯一可用的工作台数据）：\n([\s\S]+)$/);
  assert.ok(ctxMatch, 'context JSON should be present in system prompt');
  const ctx = JSON.parse(ctxMatch[1]);
  const mentionedIds = (ctx.mentionedProjects || []).map(p => p.id).sort();
  assert.deepEqual(mentionedIds, ['p75', 'p76'], 'numeric boundary paper#75 must match p75 and not p750');
  assert.ok(ctx.activeProjects.some(p => p.id === 'p75' && Array.isArray(p.modules) && p.modules.includes('技术')));
  assert.ok(ctx.openTasks.some(t => t.id === 't75' && t.module === '技术'));
  assert.doesNotMatch(system, /OtherPrivateProject|p77|other-progress-secret|other-next-secret|OtherTaskSecret|other-note-secret|other-doc-secret/);
  assert.doesNotMatch(system, /客户甲敏感|负责人甲敏感|alpha-note-secret|alpha-doc-secret/);
  assert.doesNotMatch(system, /客户乙绝密|负责人乙绝密/);
  assert.doesNotMatch(system, /客户丙敏感|负责人丙敏感|gamma-doc-secret/);
  assert.equal(readState(db).inbox.length, 0);
});

test('unknown and duplicate project mentions ask for clarification without upstream call or new project', async () => {
  const db = makeDb({
    projects: [
      { id: 'd1', num: 1, name: '重名项目', type: '总结', stage: '材料收集', progress: 'one' },
      { id: 'd2', num: 2, name: '重名项目', type: '技术标书撰写', stage: '投标', progress: 'two' },
      { id: 'p1', num: 3, name: 'Alpha', type: '客户方案交流', stage: '需求调研', progress: 'alpha' },
    ],
  });
  const requests = installHermesMock({
    reply: '不应调用',
    suggestions: [{ type: 'project_progress', projectId: 'p1', progress: 'bad' }],
  });

  const duplicated = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '给重名项目创建跟进任务' },
  });
  assert.equal(duplicated.status, 200);
  assert.equal(duplicated.json.clarificationRequired, true);
  assert.match(duplicated.json.reply, /同名|多个/);
  assert.match(duplicated.json.reply, /编号/);
  assert.equal(duplicated.json.suggestions.length, 0);
  assert.equal(requests.length, 0);
  assert.equal(readState(db).inbox.length, 0);
  assert.equal(readState(db).tasks.length, 0);

  const unknown = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '把 #999 的进展更新一下，paper 999 也顺便归档' },
  });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.clarificationRequired, true);
  assert.match(unknown.json.reply, /未找到/);
  assert.match(unknown.json.reply, /不会自动新建项目/);
  assert.equal(unknown.json.suggestions.length, 0);
  assert.equal(requests.length, 0);
  const state = readState(db);
  assert.equal(state.projects.length, 3);
  assert.equal(state.inbox.length, 0);
  assert.equal(state.projects.find(project => project.id === 'p1').progress, 'alpha');

  const history = await callExtra(db, { path: '/api/extra/chat?projectId=' });
  assert.equal(history.status, 200);
  assert.equal(history.json.messages.length, 4);
});

test('multi-project one-sentence follow-up tasks stay separated and confirm in one batch idempotently', async () => {
  const db = makeDb({
    revision: 3,
    projects: [
      { id: 'p1', num: 1, paperNo: 1, name: 'Alpha', type: '客户方案交流', stage: '需求调研' },
      { id: 'p2', num: 2, name: 'Beta', type: '技术标书撰写', stage: '投标' },
    ],
    tasks: [],
  });
  const requests = installHermesMock(entry => {
    const system = systemText(entry);
    assert.match(system, /mentionedProjects/);
    assert.match(system, /"id":"p1"/);
    assert.match(system, /"id":"p2"/);
    return {
      reply: '已为两个项目分别整理跟进任务，请确认。',
      suggestions: [
        { type: 'create_task', projectId: 'p1', title: '跟进 Alpha 方案', due: '2026-12-25', followUp: '2026-12-24', priority: '高' },
        { type: 'create_task', projectId: 'p2', title: '跟进 Beta 标书', due: '2026-12-26', followUp: '2026-12-25', waiting: true, waitingFor: '客户反馈' },
      ],
    };
  });

  const sent = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '给 paper 1 和 #2 各创建一个跟进任务' },
  });
  assert.equal(sent.status, 200);
  assert.equal(requests.length, 1);
  assert.equal(sent.json.suggestions.length, 2);
  let state = readState(db);
  assert.equal(state.tasks.length, 0);
  assert.equal(state.inbox.length, 2);
  const alphaCard = state.inbox.find(item => item.payload.projectId === 'p1');
  const betaCard = state.inbox.find(item => item.payload.projectId === 'p2');
  assert.ok(alphaCard && betaCard);
  assert.equal(alphaCard.crossProject, false);
  assert.equal(betaCard.crossProject, false);
  assert.equal(alphaCard.source.assistantMessageId, betaCard.source.assistantMessageId);
  assert.equal(alphaCard.roundId, betaCard.roundId);

  const confirmed = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: {
      revision: state.revision,
      ids: [alphaCard.id, betaCard.id],
      items: [
        { id: alphaCard.id, payload: alphaCard.payload, itemVersion: alphaCard.version },
        { id: betaCard.id, payload: betaCard.payload, itemVersion: betaCard.version },
      ],
    },
  });
  assert.equal(confirmed.status, 200);
  state = readState(db);
  assert.equal(state.tasks.length, 2);
  const alphaTask = state.tasks.find(task => task.title === '跟进 Alpha 方案');
  const betaTask = state.tasks.find(task => task.title === '跟进 Beta 标书');
  assert.equal(alphaTask.projectId, 'p1');
  assert.equal(alphaTask.due, '2026-12-25');
  assert.equal(alphaTask.followUp, '2026-12-24');
  assert.equal(alphaTask.priority, '高');
  assert.equal(betaTask.projectId, 'p2');
  assert.equal(betaTask.due, '2026-12-26');
  assert.equal(betaTask.waiting, true);
  assert.equal(betaTask.waitingFor, '客户反馈');

  const replay = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: state.revision - 1, ids: [alphaCard.id, betaCard.id] },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.idempotent, true);
  assert.equal(readState(db).tasks.length, 2);
});

test('extended project_progress validates fields strictly, preserves unmentioned fields, and archives clear waiting', async () => {
  const db = makeDb({
    revision: 2,
    projects: [
      {
        id: 'p1', num: 1, paperNo: 1, name: 'Alpha', type: '技术标书撰写', stage: '标书编制',
        progress: '旧进展', nextStep: '旧下一步', status: 'active', waiting: true, waitingFor: '旧等待对象',
        followUp: '2026-12-20', due: '2026-12-21', bidDue: '2026-12-22', priority: '中', risk: '低',
        owner: '旧负责人', client: '旧客户', extraKeep: 'keep-me',
      },
      {
        id: 'p2', num: 2, name: 'Beta', type: '客户方案交流', stage: '方案交流',
        progress: 'Beta 旧进展', nextStep: 'Beta 下一步', status: 'active', waiting: true, waitingFor: '厂商报价',
        due: '2026-12-30', priority: '中', risk: '低', owner: 'Beta 负责人', client: 'Beta 客户',
      },
      {
        id: 'p3', num: 3, name: 'Gamma', type: '总结', stage: '数据核对',
        progress: 'Gamma 旧进展', nextStep: 'Gamma 旧下一步', status: 'active', waiting: false,
      },
    ],
    tasks: [],
  });
  const requests = installHermesMock({
    reply: '已生成项目更新建议，请确认。',
    suggestions: [
      {
        type: 'project_progress', projectId: 'p1', stage: '投标', progress: '新进展', nextStep: '新下一步',
        status: 'paused', waiting: true, waitingFor: '客户确认', followUp: '2026-12-25',
        due: '2026-12-26', bidDue: '2026-12-27', priority: '高', risk: '高', owner: '新负责人', client: '新客户',
      },
      { type: 'project_progress', projectId: 'p1', progress: 'invalid status', status: 'done' },
      { type: 'project_progress', projectId: 'p1', progress: 'invalid date', due: '2026-02-30' },
      { type: 'project_progress', projectId: 'p1', progress: 'invalid date format', followUp: '2026/12/25' },
      { type: 'project_progress', projectId: 'p1', progress: 'invalid priority', priority: '紧急' },
      { type: 'project_progress', projectId: 'p1', progress: 'invalid risk', risk: '超急' },
      { type: 'project_progress', projectId: 'p1', progress: 'invalid stage', stage: '不存在的阶段' },
      { type: 'project_progress', projectId: 'p1', progress: 'invalid waiting', waiting: 'yes' },
      { type: 'project_progress', projectId: 'p1', progress: 'invalid owner', owner: 123 },
      { type: 'project_progress', projectId: 'p3', progress: '只改进展' },
      { type: 'project_progress', projectId: 'p2', status: 'archived' },
    ],
  });

  const sent = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '更新 paper 1 和 #2 的项目状态' },
  });
  assert.equal(sent.status, 200);
  assert.equal(requests.length, 1);
  const state = readState(db);
  assert.equal(state.inbox.length, 3);
  const full = state.inbox.find(item => item.payload.progress === '新进展');
  const partial = state.inbox.find(item => item.payload.projectId === 'p3');
  const archive = state.inbox.find(item => item.payload.projectId === 'p2');
  assert.ok(full && partial && archive);
  assert.match(full.summary, /Alpha/);
  assert.match(full.summary, /旧进展/);
  assert.match(full.summary, /新进展/);
  assert.equal(full.changes.find(change => change.field === 'progress').before, '旧进展');
  assert.equal(full.changes.find(change => change.field === 'progress').after, '新进展');
  assert.equal(full.impact.complete, false);
  assert.match(full.impact.summary, /不连带完成关联任务/);
  assert.equal(archive.changes.find(change => change.field === 'waiting').after, false);
  assert.equal(archive.changes.find(change => change.field === 'waitingFor').after, '');

  let current = readState(db);
  const confirmFull = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: current.revision, ids: [full.id] },
  });
  assert.equal(confirmFull.status, 200);
  current = readState(db);
  let p1 = current.projects.find(project => project.id === 'p1');
  assert.equal(p1.stage, '投标');
  assert.equal(p1.progress, '新进展');
  assert.equal(p1.nextStep, '新下一步');
  assert.equal(p1.status, 'paused');
  assert.equal(p1.waiting, true);
  assert.equal(p1.waitingFor, '客户确认');
  assert.equal(p1.followUp, '2026-12-25');
  assert.equal(p1.due, '2026-12-26');
  assert.equal(p1.bidDue, '2026-12-27');
  assert.equal(p1.priority, '高');
  assert.equal(p1.risk, '高');
  assert.equal(p1.owner, '新负责人');
  assert.equal(p1.client, '新客户');
  assert.equal(p1.extraKeep, 'keep-me');

  const confirmPartial = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: current.revision, ids: [partial.id] },
  });
  assert.equal(confirmPartial.status, 200);
  current = readState(db);
  p1 = current.projects.find(project => project.id === 'p1');
  assert.equal(p1.progress, '新进展');
  assert.equal(p1.nextStep, '新下一步');
  assert.equal(p1.stage, '投标');
  assert.equal(p1.client, '新客户');
  const p3 = current.projects.find(project => project.id === 'p3');
  assert.equal(p3.progress, '只改进展');
  assert.equal(p3.nextStep, 'Gamma 旧下一步');
  assert.equal(p3.stage, '数据核对');
  assert.equal(p3.status, 'active');

  const confirmArchive = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: current.revision, ids: [archive.id] },
  });
  assert.equal(confirmArchive.status, 200);
  current = readState(db);
  const p2 = current.projects.find(project => project.id === 'p2');
  assert.equal(p2.status, 'archived');
  assert.equal(p2.waiting, false);
  assert.equal(p2.waitingFor, '');
  assert.equal(p2.progress, 'Beta 旧进展');
  assert.equal(p2.nextStep, 'Beta 下一步');
  assert.equal(p2.due, '2026-12-30');
});

test('project_progress can clear waiting and dates while rejecting invalid manual updates', async () => {
  const db = makeDb({
    revision: 1,
    projects: [{
      id: 'p1', num: 1, paperNo: 1, name: 'Alpha', type: '客户方案交流', stage: '需求调研', progress: '旧', nextStep: '旧下一步',
      status: 'active', waiting: true, waitingFor: '客户', followUp: '2026-12-20', due: '2026-12-21', bidDue: '2026-12-22',
      priority: '高', risk: '中', owner: '甲', client: '乙',
    }],
    inbox: [
      makeInboxItem({
        id: 'i-wait', type: 'project_progress', scopeProjectId: 'p1',
        payload: { projectId: 'p1', waiting: false, waitingFor: '', followUp: '2026-12-31', due: '', bidDue: '' },
      }),
      makeInboxItem({
        id: 'i-bad', type: 'project_progress', scopeProjectId: 'p1',
        payload: { projectId: 'p1', progress: '不会写入', status: 'bogus' },
      }),
      makeInboxItem({
        id: 'i-missing', type: 'project_progress', scopeProjectId: '',
        payload: { projectId: 'missing', progress: '不会写入' },
      }),
    ],
  });

  const badUpdate = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/update',
    body: { revision: 1, id: 'i-wait', itemVersion: 1, payload: { due: '2026-13-99' } },
  });
  assert.equal(badUpdate.status, 400);
  assert.equal(badUpdate.json.error.code, 'invalid_suggestion');

  const badConfirm = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 1, ids: ['i-bad'] },
  });
  assert.equal(badConfirm.status, 400);
  assert.equal(readState(db).projects[0].progress, '旧');
  assert.ok(readState(db).inbox.some(item => item.id === 'i-bad'));

  const ok = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 1, ids: ['i-wait'] },
  });
  assert.equal(ok.status, 200);
  let project = readState(db).projects[0];
  assert.equal(project.waiting, false);
  assert.equal(project.waitingFor, '');
  assert.equal(project.followUp, '2026-12-31');
  assert.equal(project.due, '');
  assert.equal(project.bidDue, '');
  assert.equal(project.priority, '高');
  assert.equal(project.risk, '中');
  assert.equal(project.owner, '甲');
  assert.equal(project.client, '乙');

  const missing = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: readState(db).revision, ids: ['i-missing'] },
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.code, 'invalid_target');
  project = readState(db).projects[0];
  assert.equal(project.progress, '旧');
});

test('explicit completion of associated tasks is optional, shows impact, and rejects cross-project tasks', async () => {
  const db = makeDb({
    revision: 2,
    projects: [
      { id: 'p1', num: 1, paperNo: 1, name: 'Alpha', type: '客户方案交流', stage: '需求调研', progress: 'old', nextStep: 'old-next' },
      { id: 'p2', num: 2, name: 'Beta', type: '技术标书撰写', stage: '投标', progress: 'beta' },
    ],
    tasks: [
      { id: 't1', projectId: 'p1', title: 'Alpha Task 1', status: 'todo' },
      { id: 't2', projectId: 'p1', title: 'Alpha Task 2', status: 'todo' },
      { id: 't3', projectId: 'p2', title: 'Beta Task', status: 'todo' },
    ],
  });
  const requests = installHermesMock({
    reply: '进展建议已生成。',
    suggestions: [
      { type: 'project_progress', projectId: 'p1', nextStep: '推进但不动任务' },
      { type: 'project_progress', projectId: 'p1', progress: '完成指定任务', completeTaskIds: ['t1'] },
      { type: 'project_progress', projectId: 'p1', owner: '完成全部关联任务', completeTasks: true },
      { type: 'project_progress', projectId: 'p1', client: '跨项目任务', completeTaskIds: ['t3'] },
    ],
  });
  const sent = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '更新 paper 1 的进展' },
  });
  assert.equal(sent.status, 200);
  assert.equal(requests.length, 1);
  let state = readState(db);
  assert.equal(state.inbox.length, 4);
  const plain = state.inbox.find(item => item.payload.nextStep === '推进但不动任务');
  const one = state.inbox.find(item => item.payload.progress === '完成指定任务');
  const all = state.inbox.find(item => item.payload.owner === '完成全部关联任务');
  const cross = state.inbox.find(item => item.payload.client === '跨项目任务');
  assert.equal(plain.impact.complete, false);
  assert.match(plain.impact.summary, /不连带完成关联任务/);
  assert.equal(one.impact.complete, true);
  assert.deepEqual(one.impact.tasks.map(task => task.id), ['t1']);
  assert.match(one.impact.summary, /Alpha Task 1/);
  assert.equal(all.impact.complete, true);
  assert.deepEqual(all.impact.tasks.map(task => task.id).sort(), ['t1', 't2']);
  assert.deepEqual(cross.impact.invalidTaskIds, ['t3']);
  assert.match(cross.impact.summary, /无效或跨项目/);
  assert.equal(state.tasks.every(task => task.status === 'todo'), true);

  const confirmCross = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: state.revision, ids: [cross.id] },
  });
  assert.equal(confirmCross.status, 400);
  assert.equal(confirmCross.json.error.code, 'invalid_target');
  state = readState(db);
  assert.equal(state.projects.find(project => project.id === 'p1').client, undefined);
  assert.equal(state.tasks.find(task => task.id === 't3').status, 'todo');
  assert.ok(state.inbox.some(item => item.id === cross.id));

  const confirmPlain = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: state.revision, ids: [plain.id] },
  });
  assert.equal(confirmPlain.status, 200);
  state = readState(db);
  assert.equal(state.tasks.every(task => task.status === 'todo'), true);

  const confirmOne = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: state.revision, ids: [one.id] },
  });
  assert.equal(confirmOne.status, 200);
  assert.deepEqual(confirmOne.json.results[0].completedTaskIds, ['t1']);
  assert.match(confirmOne.json.results[0].message, /同时完成 1 个关联任务/);
  state = readState(db);
  assert.equal(state.tasks.find(task => task.id === 't1').status, 'done');
  assert.equal(state.tasks.find(task => task.id === 't2').status, 'todo');
  assert.equal(state.tasks.find(task => task.id === 't3').status, 'todo');

  const confirmAll = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: state.revision, ids: [all.id] },
  });
  assert.equal(confirmAll.status, 200);
  state = readState(db);
  assert.equal(state.tasks.find(task => task.id === 't1').status, 'done');
  assert.equal(state.tasks.find(task => task.id === 't2').status, 'done');
  assert.equal(state.tasks.find(task => task.id === 't3').status, 'todo');
});

test('stale project_progress confirmation does not overwrite newer project state', async () => {
  const db = makeDb({
    revision: 1,
    projects: [{ id: 'p1', num: 1, paperNo: 1, name: 'Alpha', type: '客户方案交流', stage: '需求调研', progress: '旧进展' }],
  });
  installHermesMock({
    reply: '请确认进展。',
    suggestions: [{ type: 'project_progress', projectId: 'p1', progress: 'AI 新进展' }],
  });
  const sent = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '更新 paper 1 的进展' },
  });
  assert.equal(sent.status, 200);
  const item = sent.json.suggestions[0];
  assert.ok(item.baseProject);

  const state = readState(db);
  state.projects[0].progress = '外部已修改';
  writeState(db, state);
  const stale = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: state.revision, ids: [item.id] },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'conflict');
  const after = readState(db);
  assert.equal(after.projects[0].progress, '外部已修改');
  assert.ok(after.inbox.some(entry => entry.id === item.id));
});

test('project-scoped cross-project progress requires explicit confirmation and stays isolated', async () => {
  const db = makeDb({
    projects: [
      { id: 'p1', name: 'Alpha', type: '客户方案交流', stage: '需求调研', progress: 'alpha-progress', client: '甲秘密' },
      { id: 'p2', name: 'Beta', type: '技术标书撰写', stage: '投标', progress: 'beta-progress-secret', client: '乙秘密' },
    ],
    tasks: [],
  });
  const requests = installHermesMock({
    reply: '已生成跨项目建议。',
    suggestions: [{ type: 'project_progress', projectId: 'p2', nextStep: '跨项目推进' }],
  });
  const sent = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '顺便更新另一个项目' },
  });
  assert.equal(sent.status, 200);
  const system = systemText(requests[0]);
  assert.doesNotMatch(system, /Beta/);
  assert.doesNotMatch(system, /beta-progress-secret/);
  assert.doesNotMatch(system, /乙秘密/);
  const crossItem = sent.json.suggestions[0];
  assert.equal(crossItem.crossProject, true);
  assert.equal(crossItem.requiresCrossProject, true);
  assert.equal(readState(db).projects.find(project => project.id === 'p2').nextStep, undefined);

  const denied = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: readState(db).revision, ids: [crossItem.id] },
  });
  assert.equal(denied.status, 400);
  assert.equal(denied.json.error.code, 'cross_project_confirmation_required');
  assert.equal(readState(db).projects.find(project => project.id === 'p2').nextStep, undefined);

  const allowed = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: readState(db).revision, ids: [crossItem.id], confirmCrossProject: true },
  });
  assert.equal(allowed.status, 200);
  const state = readState(db);
  assert.equal(state.projects.find(project => project.id === 'p2').nextStep, '跨项目推进');
  assert.equal(state.projects.find(project => project.id === 'p1').progress, 'alpha-progress');
});
