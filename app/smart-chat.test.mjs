import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { extra } from './extra.mjs';

const originalFetch = globalThis.fetch;
let savedUrl;
let savedToken;

function makeDb({ projects = [], tasks = [], notes = [], events = [], inbox = [], settings = {}, revision = 1 } = {}) {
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
    JSON.stringify({ revision, projects, tasks, notes, events, inbox, settings })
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

function installHermesMock(replyFactory) {
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const parsed = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const entry = { url: String(url), headers: init.headers || {}, body: parsed };
    requests.push(entry);
    const content = typeof replyFactory === 'function' ? replyFactory(entry, requests.length) : replyFactory;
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

function systemText(entry) {
  return entry.body.messages
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n');
}

async function captureLogs(fn) {
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    console.log = originalLog;
  }
}

test.beforeEach(() => {
  savedUrl = process.env.HERMES_URL;
  savedToken = process.env.HERMES_TOKEN;
  process.env.HERMES_URL = 'http://127.0.0.1:9';
  process.env.HERMES_TOKEN = 'offline-smart-chat-token';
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

test('chat prompt requires boolean waiting, smart proactive rules, and accepts strict boolean strings', async () => {
  const db = makeDb({
    projects: [
      { id: 'p1', num: 1, name: 'Alpha', type: '技术标书撰写', stage: '标书编制', progress: '旧进展', waiting: false },
    ],
    tasks: [
      { id: 't1', projectId: 'p1', title: '偏离表', status: 'todo', waiting: true, waitingFor: '旧材料' },
    ],
  });
  const requests = installHermesMock({
    reply: '已生成待确认建议，请确认。',
    suggestions: [
      {
        type: 'project_progress', projectId: 'p1', progress: '技术文件主要方案已完成',
        waiting: 'true', waitingFor: '厂商材料',
      },
      {
        type: 'update_task', taskId: 't1', waiting: 'false',
      },
      {
        type: 'project_progress', projectId: 'p1', nextStep: '不应通过', waiting: 'yes',
      },
    ],
  });

  const result = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '记录一下：技术文件主要方案已完成，偏离表等厂商材料' },
  });
  assert.equal(result.status, 200);
  assert.equal(requests.length, 1);
  const system = systemText(requests[0]);
  assert.match(system, /聊天智能建议规则/);
  assert.match(system, /明确陈述项目进展/);
  assert.match(system, /普通咨询/);
  assert.match(system, /不猜测/);
  assert.match(system, /waiting 字段必须是 JSON 布尔值 true\/false/);
  assert.doesNotMatch(system, /"waiting":\s*"true\|false"/);

  assert.equal(result.json.suggestions.length, 2);
  const progress = result.json.suggestions.find(item => item.type === 'project_progress');
  const taskUpdate = result.json.suggestions.find(item => item.type === 'update_task');
  assert.equal(progress.payload.waiting, true);
  assert.equal(progress.payload.waitingFor, '厂商材料');
  assert.equal(taskUpdate.payload.waiting, false);
  assert.equal(result.json.filteredCount, 1);
  assert.equal(result.json.suggestionRetryable, false);

  const state = readState(db);
  assert.equal(state.projects[0].progress, '旧进展');
  assert.equal(state.projects[0].waiting, false);
  assert.equal(state.tasks[0].waiting, true);
  assert.equal(state.inbox.length, 2);
});

test('original progress+waiting sentence auto-repairs once before saving and stays pending until confirm', async () => {
  const sentence = '技术文件主要的方案完成了，偏离表还需要等待厂商材料给到我。';
  const db = makeDb({
    projects: [
      { id: 'p1', num: 1, name: 'Alpha', type: '技术标书撰写', stage: '标书编制', progress: '方案初稿', waiting: false },
    ],
  });
  const requests = installHermesMock((entry, count) => {
    if (count === 1) return { reply: '收到。', suggestions: [] };
    return {
      reply: '已生成 1 条待确认建议。',
      suggestions: [
        {
          type: 'project_progress', projectId: 'p1',
          progress: '技术文件主要方案已完成，偏离表仍在等待厂商材料',
          waiting: true, waitingFor: '厂商材料',
        },
      ],
    };
  });

  const { result, logs } = await captureLogs(() => callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: sentence },
  }));
  assert.equal(result.status, 200);
  assert.equal(requests.length, 2, 'only one repair round');
  const repairLast = requests[1].body.messages[requests[1].body.messages.length - 1];
  assert.equal(typeof repairLast.content, 'string');
  assert.match(repairLast.content, /修复一次/);
  assert.match(repairLast.content, /技术文件主要的方案完成了/);

  assert.equal(result.json.suggestions.length, 1);
  assert.equal(result.json.inbox.length, 1);
  assert.equal(result.json.suggestionRetryable, false);
  assert.match(result.json.reply, /1 条/);
  const item = result.json.suggestions[0];
  assert.equal(item.type, 'project_progress');
  assert.equal(item.payload.projectId, 'p1');
  assert.equal(item.payload.waiting, true);
  assert.equal(item.payload.waitingFor, '厂商材料');
  assert.equal(item.status, 'pending');

  const state = readState(db);
  assert.equal(state.projects[0].progress, '方案初稿');
  assert.equal(state.projects[0].waiting, false);
  assert.equal(state.inbox.length, 1);
  const messages = db.prepare('SELECT role, content FROM extra_chat_messages WHERE project_id = ? ORDER BY id ASC').all('p1');
  assert.equal(messages.length, 2, 'no double-written chat round');
  assert.equal(messages[0].content, sentence);
  assert.equal(messages[1].content, result.json.reply);

  const logText = logs.join('\n');
  assert.match(logText, /chat_suggestions/);
  assert.match(logText, /"validCount":1/);
  assert.match(logText, /"repairAttempted":true/);
  assert.doesNotMatch(logText, /技术文件|偏离表|厂商材料/);
});

test('repair does not resend attachments and failed repair is retryable without false claims', async () => {
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2d8AAAAASUVORK5CYII=';
  const db = makeDb({
    projects: [
      { id: 'p1', num: 1, name: 'Alpha', type: '技术标书撰写', stage: '标书编制', progress: '旧进展' },
    ],
  });
  const requests = installHermesMock((entry, count) => {
    if (count === 1) return { reply: '已生成待确认建议卡片。', suggestions: [{ type: 'project_progress', projectId: 'p1', progress: '新进展', waiting: 'maybe' }] };
    return new Error('upstream failed');
  });

  const result = await callExtra(db, {
    method: 'POST',
    body: {
      projectId: 'p1',
      message: '技术文件方案完成了，偏离表还需要等待厂商材料给到我。',
      images: [{ name: 'board.png', dataUrl: tinyPng }],
      files: [{ name: 'notes.md', content: 'UNIQUE_ATTACHMENT_BODY_MARKER_4455' }],
    },
  });
  assert.equal(result.status, 200);
  assert.equal(requests.length, 2, 'one repair attempt only');
  const firstJson = JSON.stringify(requests[0].body);
  assert.match(firstJson, /UNIQUE_ATTACHMENT_BODY_MARKER_4455/);
  assert.match(firstJson, /iVBORw0KGgo/);
  const secondJson = JSON.stringify(requests[1].body);
  assert.equal(secondJson.includes('UNIQUE_ATTACHMENT_BODY_MARKER_4455'), false, 'do not resend file body');
  assert.equal(secondJson.includes('iVBORw0KGgo'), false, 'do not resend image data');
  assert.equal(secondJson.includes('image_url'), false, 'repair request is text-only');

  assert.equal(result.json.suggestions.length, 0);
  assert.equal(result.json.suggestionRetryable, true);
  assert.doesNotMatch(result.json.reply, /已生成.*建议卡片|已生成.*条/);
  assert.match(result.json.reply, /没有生成可入箱的有效建议|未改动/);
  assert.deepEqual(result.json.attachments, {
    images: [{ name: 'board.png' }],
    files: [{ name: 'notes.md', chars: 34 }],
  });
  const state = readState(db);
  assert.equal(state.projects[0].progress, '旧进展');
  assert.equal(state.inbox.length, 0);
  const messages = db.prepare('SELECT COUNT(*) AS count FROM extra_chat_messages WHERE project_id = ?').get('p1');
  assert.equal(Number(messages.count), 2);
});

test('repair still invalid after one round returns suggestionRetryable true and stops', async () => {
  const db = makeDb({
    projects: [{ id: 'p1', name: 'Alpha', type: '技术标书撰写', stage: '标书编制', progress: '旧进展' }],
  });
  const requests = installHermesMock((entry, count) => {
    if (count === 1) return { reply: '已生成建议卡。', suggestions: [] };
    return { reply: '已生成建议卡。', suggestions: [{ type: 'project_progress', projectId: 'p1', progress: 'x', waiting: 'maybe' }] };
  });
  const result = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '技术文件主要方案完成了，偏离表还需要等待厂商材料' },
  });
  assert.equal(result.status, 200);
  assert.equal(requests.length, 2);
  assert.equal(result.json.suggestions.length, 0);
  assert.equal(result.json.suggestionRetryable, true);
  assert.doesNotMatch(result.json.reply, /已生成/);
  assert.equal(readState(db).inbox.length, 0);
});

test('ordinary consultation and explicit refusal stay text-only without repair', async () => {
  const db = makeDb({
    projects: [{ id: 'p1', name: 'Alpha', type: '技术标书撰写', stage: '标书编制', progress: '旧进展' }],
  });
  const requests = installHermesMock({ reply: '先确认需求边界和验收标准。', suggestions: [] });

  const consult = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '这个方案一般有哪些风险？' },
  });
  assert.equal(consult.status, 200);
  assert.equal(requests.length, 1);
  assert.equal(consult.json.suggestions.length, 0);
  assert.equal(consult.json.suggestionRetryable, false);

  const refusal = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '不要修改任何数据，我只是问问怎么理解这个词' },
  });
  assert.equal(refusal.status, 200);
  assert.equal(requests.length, 2, 'one upstream call per turn, no repair');
  assert.equal(refusal.json.suggestions.length, 0);
  assert.equal(refusal.json.suggestionRetryable, false);
  assert.equal(readState(db).inbox.length, 0);
});

test('duplicate, no-change, privacy, and clarification paths do not over-retry', async () => {
  const db = makeDb({
    projects: [
      { id: 'p1', num: 1, name: 'Alpha', type: '技术标书撰写', stage: '标书编制', progress: '旧进展', waiting: false },
      { id: 'p2', num: 2, name: 'PrivateBeta', type: '技术标书撰写', stage: '投标', progress: 'secret-progress', aiScopePolicy: { forbidCrossProject: true, excludeFromGlobalAi: true } },
    ],
  });
  const requests = installHermesMock((entry, count) => {
    if (count === 1 || count === 2) {
      return {
        reply: '已生成 1 条待确认建议。',
        suggestions: [{ type: 'project_progress', projectId: 'p1', progress: '新进展', waiting: true, waitingFor: '厂商材料' }],
      };
    }
    if (count === 3) {
      return {
        reply: '已整理建议，请确认。',
        suggestions: [{ type: 'project_progress', projectId: 'p1', progress: '旧进展', waiting: false }],
      };
    }
    if (count === 4) {
      return {
        reply: '已生成待确认建议卡片。',
        suggestions: [{ type: 'project_progress', projectId: 'p2', progress: 'secret-progress' }],
      };
    }
    return { reply: '不应调用', suggestions: [] };
  });

  const first = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '技术文件方案完成了，偏离表等待厂商材料' },
  });
  assert.equal(first.status, 200);
  assert.equal(requests.length, 1);
  assert.equal(first.json.suggestions.length, 1);

  const duplicate = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '技术文件方案完成了，偏离表等待厂商材料' },
  });
  assert.equal(duplicate.status, 200);
  assert.equal(requests.length, 2, 'duplicate must not trigger repair');
  assert.equal(duplicate.json.suggestions.length, 0);
  assert.equal(duplicate.json.filteredCount, 1);
  assert.equal(duplicate.json.suggestionDiagnostics.filteredReasons.duplicate, 1);
  assert.equal(duplicate.json.suggestionRetryable, false);
  assert.doesNotMatch(duplicate.json.reply, /已生成/);
  assert.equal(readState(db).inbox.length, 1);

  const noChange = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '更新一下进展：方案还是旧进展，等待厂商材料' },
  });
  assert.equal(noChange.status, 200);
  assert.equal(requests.length, 3, 'no-change must not trigger repair');
  assert.equal(noChange.json.suggestions.length, 0);
  assert.equal(noChange.json.suggestionDiagnostics.filteredReasons.no_change, 1);
  assert.equal(noChange.json.suggestionRetryable, false);
  assert.doesNotMatch(noChange.json.reply, /已整理建议/);

  const { result: privacy, logs } = await captureLogs(() => callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '请更新 Alpha 的进展' },
  }));
  assert.equal(privacy.status, 200);
  assert.equal(requests.length, 4, 'privacy filter must not trigger repair');
  assert.equal(privacy.json.suggestions.length, 0);
  assert.equal(privacy.json.suggestionDiagnostics.filteredReasons.privacy, 1);
  assert.equal(privacy.json.suggestionRetryable, false);
  assert.doesNotMatch(logs.join('\n'), /PrivateBeta|secret-progress|Alpha/);

  const beforeClarify = requests.length;
  const clarify = await callExtra(db, {
    method: 'POST',
    body: { projectId: '', message: '把 #999 的进展更新一下' },
  });
  assert.equal(clarify.status, 200);
  assert.equal(clarify.json.clarificationRequired, true);
  assert.equal(clarify.json.suggestions.length, 0);
  assert.equal(clarify.json.suggestionRetryable, false);
  assert.equal(requests.length, beforeClarify, 'clarification is local without retry');
});

test('feedback counts only cards actually inserted and preserves valid items when some are filtered', async () => {
  const db = makeDb({
    projects: [{ id: 'p1', name: 'Alpha', type: '技术标书撰写', stage: '标书编制', progress: '旧进展' }],
  });
  installHermesMock({
    reply: '已生成 2 条待确认建议，请确认。',
    suggestions: [
      { type: 'project_progress', projectId: 'p1', progress: '新进展' },
      { type: 'project_progress', projectId: 'p1', progress: '旧进展' },
    ],
  });

  const result = await callExtra(db, {
    method: 'POST',
    body: { projectId: 'p1', message: '更新进展：方案有新进展' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.suggestions.length, 1);
  assert.equal(result.json.filteredCount, 1);
  assert.match(result.json.reply, /1 条/);
  assert.doesNotMatch(result.json.reply, /2 条/);
  const state = readState(db);
  assert.equal(state.inbox.length, 1);
  const history = db.prepare('SELECT content FROM extra_chat_messages WHERE project_id = ? AND role = ?').get('p1', 'assistant');
  assert.equal(history.content, result.json.reply);
  assert.equal(state.projects[0].progress, '旧进展');
});

test('global progress and follow-up request repair missing cards without naming a project', async () => {
  for (const message of ['技术文件主要的方案完成了，偏离表还需要等待厂商材料给到我','那你给我任务建议']) {
    const db=makeDb({projects:[{id:'p1',name:'Alpha',progress:'初稿'}]});
    const requests=installHermesMock((entry,n)=>n===1?{reply:'给你三条修改建议，三条都点确认后才会生效。',suggestions:[]}:{reply:'建议卡两条。',suggestions:[{type:'project_progress',projectId:'p1',progress:'等待厂商材料'}]});
    const {json}=await callExtra(db,{method:'POST',body:{projectId:'',message}});
    assert.equal(requests.length,2);assert.equal(json.suggestions.length,1);assert.doesNotMatch(json.reply,/两条|三条/);assert.match(json.reply,/1 条/);
  }
});
test('refusal and ordinary how-to questions cannot become unwanted cards',async()=>{
  for(const message of ['只要文字，不要修改数据','怎么判断技术方案是否完成了？']){
    const db=makeDb({projects:[{id:'p1',name:'Alpha',progress:'初稿'}]});
    const requests=installHermesMock({reply:'方案需要验收。',suggestions:[{type:'project_progress',projectId:'p1',progress:'已完成'}]});
    const {json}=await callExtra(db,{method:'POST',body:{projectId:'p1',message}});
    assert.equal(requests.length,1);assert.equal(json.suggestions.length,0);assert.equal(readState(db).inbox.length,0);
  }
});

