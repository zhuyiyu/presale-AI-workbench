import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { extra } from './extra.mjs';

const originalFetch = globalThis.fetch;
let savedUrl;
let savedToken;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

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
    JSON.stringify({
      revision,
      projects,
      tasks,
      notes,
      events,
      inbox,
      settings,
    })
  );
  const insertDoc = db.prepare(
    'INSERT INTO document_versions (project_id, task_id, version, markdown) VALUES (?, ?, ?, ?)'
  );
  for (const doc of docs) {
    insertDoc.run(doc.projectId, doc.taskId || '', doc.version || 1, doc.markdown || '');
  }
  return db;
}

function readState(db) {
  const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
  return { revision: Number(row.revision), ...JSON.parse(row.data) };
}

function writeState(db, state) {
  const revision = Number.isSafeInteger(state.revision) ? state.revision : 1;
  db.prepare('UPDATE app_state SET revision = ?, data = ? WHERE id = 1').run(
    revision,
    JSON.stringify({ ...state, revision })
  );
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

function systemText(requestEntry) {
  return requestEntry.body.messages
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n');
}

function makeInboxItem(overrides = {}) {
  const type = overrides.type || 'create_task';
  const payload = overrides.payload || {};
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
    payload,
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
  process.env.HERMES_URL = 'http://127.0.0.1:9';
  process.env.HERMES_TOKEN = 'offline-test-token';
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

test('project reports use local Monday and exclude unassigned events, notes and other focus tasks', async () => {
  const day=todayKey(),monday=new Date();
  monday.setDate(monday.getDate()-(monday.getDay()+6)%7);monday.setHours(0,1,0,0);
  const db=makeDb({projects:[{id:'p1',name:'Inside'},{id:'p2',name:'outside-project'}],
    tasks:[{id:'t2',projectId:'p2',title:'outside-task',status:'todo'}],
    settings:{focus:{[day]:['t2']}},
    events:[{id:'e',title:'outside-event',date:day},{id:'e1',title:'inside-event',date:day,projectId:'p1'}],
    notes:[{id:'n',text:'outside-note',createdAt:day},{id:'n2',text:'monday-local',createdAt:monday.toISOString(),projectId:'p1'}]});
  const reqs=installHermesMock({reply:'ok',suggestions:[]});
  for(const kind of ['today','weekly']) {
    const r=await callExtra(db,{method:'POST',path:'/api/extra/generate',body:{projectId:'p1',kind}});
    assert.equal(r.status,200);
    const payload=systemText(reqs.at(-1));
    assert.doesNotMatch(payload,/outside-/);assert.match(payload,/inside-event/);
    if(kind==='weekly')assert.match(payload,/monday-local/);
  }
  db.close();
});

test('controlled context is scoped to project/global and cross-project sync requires confirmation without sensitive fields', async () => {
  const db = makeDb({
    projects: [
      { id: 'p1', name: 'Alpha', client: '客户甲敏感', type: '客户方案交流', stage: '需求调研', progress: 'alpha-progress', nextStep: 'alpha-next' },
      { id: 'p2', name: 'Beta', client: '客户乙绝密', type: '技术标书撰写', stage: '投标', progress: 'beta-secret-progress', nextStep: 'beta-secret-next' },
    ],
    tasks: [
      { id: 't1', projectId: 'p1', title: 'AlphaTask', status: 'todo' },
      { id: 't2', projectId: 'p2', title: 'BetaTask', status: 'todo' },
    ],
    notes: [
      { id: 'n1', projectId: 'p1', text: 'alpha-note', category: '客户沟通' },
      { id: 'n2', projectId: 'p2', text: 'beta-note-secret', category: '客户沟通' },
      { id: 'n3', projectId: '', text: 'global-note', category: '其他' },
    ],
    docs: [
      { projectId: 'p1', taskId: '', version: 1, markdown: 'alpha-project-doc' },
      { projectId: 'p1', taskId: 't1', version: 2, markdown: 'alpha-task-doc' },
      { projectId: 'p2', taskId: '', version: 1, markdown: 'beta-project-doc-secret' },
    ],
  });
  const requests = installHermesMock({ reply: '收到', suggestions: [] });

  const p1 = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '总结当前项目' },
  });
  assert.equal(p1.status, 200);
  assert.equal(requests.length, 1);
  const p1System = systemText(requests[0]);
  assert.match(p1System, /AlphaTask/);
  assert.match(p1System, /alpha-note/);
  assert.match(p1System, /alpha-project-doc/);
  assert.match(p1System, /alpha-task-doc/);
  assert.doesNotMatch(p1System, /BetaTask/);
  assert.doesNotMatch(p1System, /beta-note-secret/);
  assert.doesNotMatch(p1System, /beta-project-doc-secret/);
  assert.doesNotMatch(p1System, /客户乙绝密/);
  assert.doesNotMatch(p1System, /beta-secret-progress/);
  const p1User = requests[0].body.messages[requests[0].body.messages.length - 1];
  assert.equal(p1User.content, '总结当前项目');
  assert.equal(requests[0].headers.Authorization, 'Bearer offline-test-token');

  requests.length = 0;
  const globalChat = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '全局问题' },
  });
  assert.equal(globalChat.status, 200);
  const globalSystem = systemText(requests[0]);
  assert.match(globalSystem, /global-note/);
  assert.match(globalSystem, /AlphaTask/);
  assert.match(globalSystem, /BetaTask/);
  assert.doesNotMatch(globalSystem, /alpha-note/);
  assert.doesNotMatch(globalSystem, /beta-note-secret/);
  assert.doesNotMatch(globalSystem, /alpha-project-doc/);
  assert.doesNotMatch(globalSystem, /beta-project-doc-secret/);
  assert.doesNotMatch(globalSystem, /客户甲敏感/);
  assert.doesNotMatch(globalSystem, /客户乙绝密/);

  requests.length = 0;
  const crossDenied = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '引用另一个项目', crossProjectIds: ['p2'] },
  });
  assert.equal(crossDenied.status, 400);
  assert.equal(crossDenied.json.error.code, 'cross_project_confirmation_required');
  assert.equal(requests.length, 0);

  const crossAllowed = await callExtra(db, {
    method: 'POST',
    body: {
      projectId: 'p1',
      message: '引用另一个项目',
      crossProjectIds: ['p2'],
      crossProjectConfirmed: true,
    },
  });
  assert.equal(crossAllowed.status, 200);
  assert.equal(requests.length, 1);
  const crossSystem = systemText(requests[0]);
  assert.match(crossSystem, /Beta/);
  assert.match(crossSystem, /技术标书撰写/);
  assert.doesNotMatch(crossSystem, /客户乙绝密/);
  assert.doesNotMatch(crossSystem, /beta-secret-progress/);
  assert.doesNotMatch(crossSystem, /beta-secret-next/);
  assert.doesNotMatch(crossSystem, /beta-note-secret/);
  assert.doesNotMatch(crossSystem, /beta-project-doc-secret/);
  assert.doesNotMatch(crossSystem, /BetaTask/);
});

test('chat structured suggestions create editable inbox cards only with source and never mutate working data directly', async () => {
  const db = makeDb({
    projects: [
      { id: 'p1', name: 'Alpha', type: '客户方案交流', stage: '需求调研' },
      { id: 'p2', name: 'Beta', type: '技术标书撰写', stage: '投标' },
    ],
    tasks: [
      { id: 't1', projectId: 'p1', title: 'TaskA', status: 'todo' },
      { id: 't2', projectId: 'p2', title: 'TaskB', status: 'todo' },
    ],
    notes: [],
    events: [],
  });
  const suggestions = [
    { type: 'create_task', projectId: 'p1', title: '准备方案', due: '2026-12-20', priority: 'high', waitingFor: '客户反馈' },
    { type: 'create_project', name: '新项目X', client: '客户X', projectType: '客户方案交流', risk: '中' },
    { type: 'project_progress', projectId: 'p1', progress: '已完成调研', nextStep: '编写方案' },
    { type: 'create_event', title: '方案评审', date: '2026-12-19', start: '10:00', end: '11:00', projectId: 'p1' },
    { type: 'create_note', text: '客户提到预算', projectId: 'p1', category: '客户沟通' },
    { type: 'decompose_tasks', projectId: 'p1', tasks: [{ title: '子任务A', due: '2026-12-21' }, { title: '子任务B', priority: '高' }] },
    { type: 'top3', taskIds: ['t1'] },
    { type: 'create_task', projectId: 'p2', title: '跨项目任务' },
  ];
  installHermesMock({ reply: '已整理建议，请确认。', suggestions });

  const sent = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '帮我安排' },
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.configured, true);
  assert.equal(sent.json.reply, '已整理建议，请确认。');
  assert.equal(sent.json.suggestions.length, 8);
  const state = readState(db);
  assert.equal(state.projects.length, 2);
  assert.equal(state.tasks.length, 2);
  assert.equal(state.notes.length, 0);
  assert.equal(state.events.length, 0);
  assert.equal(state.inbox.length, 8);
  for (const item of state.inbox) {
    assert.equal(item.status, 'pending');
    assert.equal(item.editable, true);
    assert.equal(item.source.kind, 'chat');
    assert.equal(item.source.projectId, 'p1');
    assert.match(item.source.label, /对话/);
    assert.ok(item.source.messageId > 0);
    assert.ok(item.createdAt);
  }
  assert.equal(state.inbox[0].payload.priority, '高');
  assert.equal(state.inbox[0].payload.waiting, true);
  assert.equal(state.inbox[0].payload.due, '2026-12-20');
  const cross = state.inbox.find(item => item.payload.projectId === 'p2');
  assert.equal(cross.crossProject, true);
  assert.equal(cross.requiresCrossProject, true);
  assert.equal(cross.targetProjectId, 'p2');
  const decompose = state.inbox.find(item => item.type === 'decompose_tasks');
  assert.equal(decompose.payload.tasks.length, 2);

  const history = await callExtra(db, { path: '/api/extra/chat?projectId=p1' });
  assert.equal(history.status, 200);
  assert.equal(history.json.messages.length, 2);
  assert.equal(history.json.messages[1].content, '已整理建议，请确认。');
  assert.equal(history.json.inbox.length, 8);

  const inbox = await callExtra(db, { path: '/api/extra/inbox?projectId=p1' });
  assert.equal(inbox.status, 200);
  assert.equal(inbox.json.items.length, 8);
  const globalInbox = await callExtra(db, { path: '/api/extra/inbox?projectId=' });
  assert.equal(globalInbox.json.items.length, 0);
});

test('unconfigured and upstream failures never fake replies or create state changes', async () => {
  const db = makeDb({ projects: [{ id: 'p1', name: 'Alpha' }] });
  delete process.env.HERMES_URL;
  delete process.env.HERMES_TOKEN;
  const initial = readState(db);

  const chat = await callExtra(db, { method: 'POST', body: { projectId: 'p1', message: 'hello' } });
  assert.equal(chat.status, 503);
  assert.equal(chat.json.error.code, 'not_configured');
  const analyze = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/analyze',
    body: { projectId: 'p1', material: { text: '材料' } },
  });
  assert.equal(analyze.status, 503);
  const generate = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/generate',
    body: { projectId: 'p1', kind: 'today' },
  });
  assert.equal(generate.status, 503);
  assert.equal(readState(db).revision, initial.revision);
  assert.deepEqual(readState(db).inbox, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM extra_materials').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM extra_chat_messages').get().count, 0);

  process.env.HERMES_URL = 'http://127.0.0.1:9';
  process.env.HERMES_TOKEN = 'offline-test-token';
  installHermesMock(new Error('upstream down'));
  const failed = await callExtra(db, { method: 'POST', body: { projectId: 'p1', message: '会失败' } });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.error.code, 'upstream_error');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM extra_chat_messages').get().count, 0);
  assert.deepEqual(readState(db).inbox, []);
});

test('inbox confirm validates revision, target scope, cross-project flag, locks, idempotency and persists edits', async () => {
  const today = todayKey();
  const db = makeDb({
    revision: 5,
    projects: [
      { id: 'p1', name: 'Alpha', type: '客户方案交流', stage: '需求调研' },
      { id: 'p2', name: 'Beta', type: '技术标书撰写', stage: '投标' },
    ],
    tasks: [
      { id: 't1', projectId: 'p1', title: 'LockedTask', status: 'todo' },
      { id: 't2', projectId: 'p1', title: 'OldFocus', status: 'todo' },
      { id: 't3', projectId: 'p1', title: 'NewFocus', status: 'todo' },
      { id: 't4', projectId: 'p2', title: 'OtherProjectTask', status: 'todo' },
    ],
    settings: {
      focus: {
        [today]: { items: [{ taskId: 't1', locked: true }, { taskId: 't2', locked: false }] },
      },
    },
    inbox: [
      makeInboxItem({
        id: 'i1',
        type: 'create_task',
        scopeProjectId: 'p1',
        payload: { projectId: 'p1', title: 'AI Task', priority: '高', due: '2026-12-25', waiting: false },
      }),
      makeInboxItem({
        id: 'i2',
        type: 'create_task',
        scopeProjectId: 'p1',
        payload: { projectId: 'p1', title: 'Idem Task' },
      }),
      makeInboxItem({
        id: 'i3',
        type: 'create_task',
        scopeProjectId: 'p1',
        targetProjectId: 'p2',
        crossProject: true,
        payload: { projectId: 'p2', title: 'Cross Task' },
      }),
      makeInboxItem({
        id: 'i4',
        type: 'create_note',
        scopeProjectId: 'p1',
        payload: { text: '旧内容', projectId: 'p1', category: '客户沟通' },
      }),
      makeInboxItem({
        id: 'i5',
        type: 'create_note',
        scopeProjectId: 'p1',
        payload: { text: '忽略我', projectId: 'p1', category: '其他' },
      }),
      makeInboxItem({
        id: 'i6',
        type: 'top3',
        scopeProjectId: 'p1',
        payload: { taskIds: ['t3', 't1'] },
      }),
      makeInboxItem({
        id: 'i7',
        type: 'decompose_tasks',
        scopeProjectId: 'p1',
        payload: {
          projectId: 'p1',
          tasks: [
            { title: 'Sub1', due: '2026-12-20', priority: '高' },
            { title: 'Sub2', priority: '低' },
          ],
        },
      }),
      makeInboxItem({
        id: 'i8',
        type: 'weekly_report',
        scopeProjectId: '',
        payload: { content: '# 周报\n完成 Alpha', periodKey: 'weekly:2026-12-14' },
      }),
    ],
  });

  const stale = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 4, ids: ['i1'] },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'conflict');
  assert.equal(readState(db).tasks.length, 4);

  const confirmed = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 5, ids: ['i1'] },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.json.idempotent, false);
  let state = readState(db);
  assert.equal(state.revision, 6);
  const createdTask = state.tasks.find(task => task.title === 'AI Task');
  assert.ok(createdTask);
  assert.equal(createdTask.projectId, 'p1');
  assert.equal(createdTask.priority, '高');
  assert.equal(createdTask.due, '2026-12-25');
  assert.equal(state.inbox.some(item => item.id === 'i1'), false);

  const retry = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 5, ids: ['i1'] },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.json.idempotent, true);
  assert.equal(readState(db).tasks.filter(task => task.title === 'AI Task').length, 1);

  const wrongAction = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/ignore',
    body: { revision: 6, ids: ['i1'] },
  });
  assert.equal(wrongAction.status, 409);
  assert.equal(wrongAction.json.error.code, 'already_processed');

  const idemFirst = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 6, ids: ['i2'], idempotencyKey: 'req-1' },
  });
  assert.equal(idemFirst.status, 200);
  assert.equal(readState(db).revision, 7);
  const idemReplay = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 6, ids: ['i2'], idempotencyKey: 'req-1' },
  });
  assert.equal(idemReplay.status, 200);
  assert.equal(idemReplay.json.idempotent, true);
  assert.equal(readState(db).tasks.filter(task => task.title === 'Idem Task').length, 1);
  const idemConflict = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 7, ids: ['i3'], idempotencyKey: 'req-1' },
  });
  assert.equal(idemConflict.status, 409);
  assert.equal(idemConflict.json.error.code, 'idempotency_key_conflict');

  const crossDenied = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 7, ids: ['i3'] },
  });
  assert.equal(crossDenied.status, 400);
  assert.equal(crossDenied.json.error.code, 'cross_project_confirmation_required');
  assert.equal(readState(db).tasks.some(task => task.title === 'Cross Task'), false);
  const crossAllowed = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 7, ids: ['i3'], confirmCrossProject: true },
  });
  assert.equal(crossAllowed.status, 200);
  state = readState(db);
  assert.equal(state.tasks.find(task => task.title === 'Cross Task').projectId, 'p2');

  const badVersion = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/update',
    body: { revision: 8, id: 'i4', itemVersion: 2, payload: { text: '新内容', projectId: 'p1', category: '会议结论' } },
  });
  assert.equal(badVersion.status, 409);
  assert.equal(badVersion.json.error.code, 'item_version_conflict');
  const edited = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/update',
    body: { revision: 8, id: 'i4', itemVersion: 1, payload: { text: '新内容', projectId: 'p1', category: '会议结论' } },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.item.version, 2);
  assert.equal(edited.json.item.payload.text, '新内容');
  assert.equal(readState(db).inbox.find(item => item.id === 'i4').payload.category, '会议结论');
  const listed = await callExtra(db, { path: '/api/extra/inbox?projectId=p1' });
  assert.equal(listed.json.items.find(item => item.id === 'i4').payload.text, '新内容');
  const noteConfirm = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 9, ids: ['i4'] },
  });
  assert.equal(noteConfirm.status, 200);
  state = readState(db);
  const createdNote = state.notes.find(note => note.text === '新内容');
  assert.ok(createdNote);
  assert.equal(createdNote.category, '会议结论');
  assert.equal(createdNote.projectId, 'p1');

  const ignored = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/ignore',
    body: { revision: 10, ids: ['i5'] },
  });
  assert.equal(ignored.status, 200);
  state = readState(db);
  assert.equal(state.inbox.some(item => item.id === 'i5'), false);
  assert.equal(state.notes.some(note => note.text === '忽略我'), false);

  const top3 = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 11, ids: ['i6'] },
  });
  assert.equal(top3.status, 200);
  state = readState(db);
  const focus = state.settings.focus[today].items;
  assert.equal(focus[0].taskId, 't1');
  assert.equal(focus[0].locked, true);
  assert.ok(focus.some(item => item.taskId === 't3'));

  const decomposed = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 12, ids: ['i7'] },
  });
  assert.equal(decomposed.status, 200);
  state = readState(db);
  const sub1 = state.tasks.find(task => task.title === 'Sub1');
  const sub2 = state.tasks.find(task => task.title === 'Sub2');
  assert.ok(sub1 && sub2);
  assert.equal(sub1.projectId, 'p1');
  assert.equal(sub1.due, '2026-12-20');
  assert.equal(sub1.priority, '高');
  assert.equal(sub2.priority, '低');
  const decomposedRetry = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 12, ids: ['i7'] },
  });
  assert.equal(decomposedRetry.status, 200);
  assert.equal(decomposedRetry.json.idempotent, true);
  assert.equal(readState(db).tasks.filter(task => task.title === 'Sub1').length, 1);

  const weekly = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 13, ids: ['i8'] },
  });
  assert.equal(weekly.status, 200);
  state = readState(db);
  const review = state.settings.reviews.find(item => item.type === 'weekly' && item.period === 'weekly:2026-12-14');
  assert.ok(review);
  assert.match(review.content, /完成 Alpha/);
});

test('inbox confirms create project, event, progress and validates invalid targets', async () => {
  const db = makeDb({
    revision: 2,
    projects: [{ id: 'p1', name: 'Alpha', type: '技术规格', stage: '调研', progress: 'old', nextStep: 'old-next' }],
    inbox: [
      makeInboxItem({
        id: 'i1',
        type: 'create_project',
        scopeProjectId: '',
        payload: { name: 'New Project', type: '技术标书撰写', stage: '投标确认', risk: '高', priority: '高', waiting: true, waitingFor: '客户' },
      }),
      makeInboxItem({
        id: 'i2',
        type: 'project_progress',
        scopeProjectId: 'p1',
        payload: { projectId: 'p1', progress: '新进展', nextStep: '新计划' },
      }),
      makeInboxItem({
        id: 'i3',
        type: 'create_event',
        scopeProjectId: 'p1',
        payload: { title: '评审会', date: '2026-12-19', start: '14:00', end: '15:00', projectId: 'p1', note: '会议室' },
      }),
      makeInboxItem({
        id: 'i4',
        type: 'create_task',
        scopeProjectId: 'p1',
        payload: { projectId: 'missing-project', title: 'Bad Target' },
      }),
    ],
  });

  const createdProject = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 2, ids: ['i1'] },
  });
  assert.equal(createdProject.status, 200);
  let state = readState(db);
  const project = state.projects.find(item => item.name === 'New Project');
  assert.ok(project);
  assert.equal(project.stage, '投标确认');
  assert.equal(project.waiting, true);
  assert.equal(project.risk, '高');

  const progress = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 3, ids: ['i2'] },
  });
  assert.equal(progress.status, 200);
  state = readState(db);
  assert.equal(state.projects.find(item => item.id === 'p1').progress, '新进展');
  assert.equal(state.projects.find(item => item.id === 'p1').nextStep, '新计划');

  const event = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 4, ids: ['i3'] },
  });
  assert.equal(event.status, 200);
  state = readState(db);
  const savedEvent = state.events.find(item => item.title === '评审会');
  assert.ok(savedEvent);
  assert.equal(savedEvent.start, '14:00');
  assert.equal(savedEvent.end, '15:00');
  assert.equal(savedEvent.projectId, 'p1');

  const badTarget = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision: 5, ids: ['i4'] },
  });
  assert.equal(badTarget.status, 400);
  assert.equal(badTarget.json.error.code, 'invalid_target');
  state = readState(db);
  assert.equal(state.tasks.length, 0);
  assert.ok(state.inbox.some(item => item.id === 'i4'));
});

test('material text/image analysis and today/followup/weekly generation feed inbox with source and persist', async () => {
  const db = makeDb({
    projects: [
      { id: 'p1', name: 'Alpha', type: '客户方案交流', stage: '需求调研', progress: 'p1 progress', nextStep: 'p1 next' },
    ],
    tasks: [
      { id: 't1', projectId: 'p1', title: 'Alpha Task', status: 'todo', due: '2026-12-18' },
    ],
    notes: [{ id: 'n1', projectId: 'p1', text: 'note text', category: '客户沟通', createdAt: '2026-12-18T01:00:00.000Z' }],
    docs: [{ projectId: 'p1', taskId: '', version: 1, markdown: 'project doc text' }],
  });
  const tokenPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l8Z6WQAAAABJRU5ErkJggg==';
  const requests = installHermesMock(entry => {
    const last = entry.body.messages[entry.body.messages.length - 1];
    const text = Array.isArray(last.content)
      ? last.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      : String(last.content);
    if (text.includes('生成今日建议')) {
      return { reply: '今日建议', suggestions: [{ type: 'top3', taskIds: ['t1'] }, { type: 'create_task', projectId: 'p1', title: '今日新任务' }] };
    }
    if (text.includes('生成项目跟进')) {
      return { reply: '项目跟进建议', suggestions: [{ type: 'project_progress', projectId: 'p1', nextStep: '推进评审' }] };
    }
    if (text.includes('周报')) {
      return { reply: '周报已生成', report: '# 本周周报\n完成 Alpha Task', suggestions: [] };
    }
    return {
      reply: '材料已分析',
      suggestions: [
        { type: 'create_note', text: '客户要求周五前报价', projectId: 'p1', category: '客户沟通' },
        { type: 'decompose_tasks', projectId: 'p1', tasks: [{ title: '整理报价', due: '2026-12-19' }] },
      ],
    };
  });

  const analyzed = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/analyze',
    body: {
      projectId: 'p1',
      material: {
        text: '客户电话说周五前需要报价',
        name: '客户电话',
        images: [{ name: 'screenshot.png', dataUrl: tokenPng }],
      },
    },
  });
  assert.equal(analyzed.status, 200);
  assert.equal(analyzed.json.material.imageCount, 1);
  assert.equal(analyzed.json.material.label, '客户电话');
  assert.equal(requests.length, 1);
  assert.ok(Array.isArray(requests[0].body.messages[1].content));
  assert.ok(requests[0].body.messages[1].content.some(part => part.type === 'image_url'));
  assert.match(systemText(requests[0]), /Alpha Task/);
  let state = readState(db);
  assert.equal(state.notes.length, 1);
  assert.equal(state.tasks.length, 1);
  const materialRows = db.prepare('SELECT * FROM extra_materials').all();
  assert.equal(materialRows.length, 1);
  assert.equal(materialRows[0].label, '客户电话');
  assert.match(materialRows[0].text, /周五前需要报价/);
  const materialItems = state.inbox.filter(item => item.source.kind === 'material');
  assert.equal(materialItems.length, 2);
  assert.equal(materialItems[0].source.materialLabel, '客户电话');

  const listedMaterials = await callExtra(db, { path: '/api/extra/materials?projectId=p1' });
  assert.equal(listedMaterials.status, 200);
  assert.equal(listedMaterials.json.items.length, 1);
  assert.equal(listedMaterials.json.items[0].images.length, 1);

  const badImage = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/analyze',
    body: { projectId: 'p1', material: { text: '', images: ['data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='] } },
  });
  assert.equal(badImage.status, 400);

  const beforeGenerate = readState(db).revision;
  const today = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/generate',
    body: { projectId: 'p1', kind: 'today' },
  });
  assert.equal(today.status, 200);
  assert.equal(today.json.kind, 'today');
  assert.ok(today.json.suggestions.length >= 2);
  assert.ok(today.json.suggestions.every(item => item.source.kind === 'today'));
  assert.ok(readState(db).revision > beforeGenerate);
  assert.equal(readState(db).tasks.filter(task => task.title === '今日新任务').length, 0);

  const followupMissing = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/generate',
    body: { projectId: '', kind: 'project_followup' },
  });
  assert.equal(followupMissing.status, 400);
  const followup = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/generate',
    body: { projectId: 'p1', kind: 'project_followup' },
  });
  assert.equal(followup.status, 200);
  assert.ok(followup.json.suggestions.every(item => item.source.kind === 'project_followup'));
  assert.match(systemText(requests[requests.length - 1]), /project doc text/);

  const weekly = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/generate',
    body: { projectId: 'p1', kind: 'weekly' },
  });
  assert.equal(weekly.status, 200);
  assert.equal(weekly.json.kind, 'weekly');
  const weeklyItem = weekly.json.suggestions.find(item => item.type === 'weekly_report');
  assert.ok(weeklyItem);
  assert.equal(weeklyItem.source.kind, 'weekly');
  assert.match(weeklyItem.payload.content, /本周周报/);
  state = readState(db);
  assert.equal(state.settings.reviews, undefined);

  const revision = readState(db).revision;
  const confirmedWeekly = await callExtra(db, {
    method: 'POST',
    path: '/api/extra/inbox/confirm',
    body: { revision, ids: [weeklyItem.id] },
  });
  assert.equal(confirmedWeekly.status, 200);
  state = readState(db);
  assert.ok(Array.isArray(state.settings.reviews));
  assert.match(state.settings.reviews[0].content, /完成 Alpha Task/);
});
