import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './server.mjs';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

async function setupHarness(hermesResponder) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v24-'));
  const passFile = join(dir, 'pass.txt');
  const pass = 'v24-agent-native-test-passphrase-24c';
  writeFileSync(passFile, `${pass}\n`);

  const capturedBodies = [];
  const mockHermes = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      capturedBodies.push(body);
      const replyObj = hermesResponder
        ? hermesResponder(body)
        : { reply: '已收到上下文。', suggestions: [] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: JSON.stringify(replyObj) } }],
      }));
    });
  });
  const hermesPort = await listen(mockHermes);

  const prev = {
    HERMES_URL: process.env.HERMES_URL,
    HERMES_TOKEN: process.env.HERMES_TOKEN,
    WB_PASSWORD_FILE: process.env.WB_PASSWORD_FILE,
    WB_NEWS_DELIVERY: process.env.WB_NEWS_DELIVERY,
  };
  process.env.HERMES_URL = `http://127.0.0.1:${hermesPort}`;
  process.env.HERMES_TOKEN = 'mock-v24-token';
  process.env.WB_PASSWORD_FILE = passFile;
  process.env.WB_NEWS_DELIVERY = 'disabled';

  const app = createApp(dir);
  const port = await listen(app);
  const baseUrl = `http://127.0.0.1:${port}`;

  const loginRes = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: pass }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  const api = (path, opts = {}) => {
    const headers = {
      Origin: baseUrl,
      ...(opts.cookie !== false ? { Cookie: cookie } : {}),
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    };
    return fetch(`${baseUrl}${path}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  };

  async function seed(state) {
    const res = await api('/api/state', { method: 'POST', body: { revision: 0, state } });
    assert.equal(res.status, 200);
    return res.json();
  }

  async function cleanup() {
    await close(app);
    await close(mockHermes);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }

  return { baseUrl, api, seed, capturedBodies, cleanup };
}

test('V2.4 Shared Actions API: list, postpone, to_waiting, note.create, optimistic lock & B1 bearer gate', async () => {
  const h = await setupHarness();
  try {
    const seeded = await h.seed({
      projects: [
        { id: 'p1', name: '园区双活存储项目', type: '技术标书撰写', stage: '标书编制', status: 'active' },
        {
          id: 'p_priv',
          name: '私密个人项目',
          type: '客户方案交流',
          stage: '需求调研',
          status: 'active',
          aiScopePolicy: { forbidCrossProject: true, excludeFromGlobalAi: true },
        },
      ],
      tasks: [
        { id: 't1', projectId: 'p1', title: '核对星号条款', status: 'todo', priority: '高', due: '2026-12-20' },
        { id: 't2', projectId: 'p1', title: '整理扫描件', status: 'todo', priority: '中', due: '2026-12-21' },
        { id: 't_priv', projectId: 'p_priv', title: '私密任务', status: 'todo', priority: '高', due: '2026-12-21' },
      ],
      notes: [],
      events: [],
      inbox: [],
    });

    // Unauthenticated access blocked
    assert.equal((await h.api('/api/actions', { cookie: false })).status, 401);
    assert.equal((await h.api('/api/state/version', { cookie: false })).status, 401);

    // List actions
    const listRes = await h.api('/api/actions');
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    const names = listJson.actions.map(a => a.name);
    for (const expected of ['task.create', 'task.update', 'task.postpone', 'task.to_waiting', 'note.create', 'project.update_progress']) {
      assert.ok(names.includes(expected), `missing action ${expected}`);
    }

    // Version endpoint
    const v1 = await (await h.api('/api/state/version')).json();
    assert.equal(v1.revision, seeded.revision);
    assert.equal(v1.pendingInboxCount, 0);

    // UI action: task.postpone batch
    const postRes = await h.api('/api/actions/task.postpone', {
      method: 'POST',
      body: { baseRevision: seeded.revision, input: { taskIds: ['t1', 't2'], targetDate: '2026-12-23' } },
    });
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.revision, seeded.revision + 1);
    assert.equal(postJson.state.tasks.find(t => t.id === 't1').due, '2026-12-23');
    assert.equal(postJson.state.tasks.find(t => t.id === 't2').due, '2026-12-23');

    // Optimistic lock conflict on stale revision
    const staleRes = await h.api('/api/actions/task.to_waiting', {
      method: 'POST',
      body: { baseRevision: seeded.revision, input: { taskId: 't1', waitingFor: '原厂林工', followUp: '2026-12-24' } },
    });
    assert.equal(staleRes.status, 409);

    // UI action: task.to_waiting with latest revision
    const waitRes = await h.api('/api/actions/task.to_waiting', {
      method: 'POST',
      body: { baseRevision: postJson.revision, input: { taskId: 't1', waitingFor: '原厂林工', followUp: '2026-12-24' } },
    });
    assert.equal(waitRes.status, 200);
    const waitJson = await waitRes.json();
    const updatedT1 = waitJson.state.tasks.find(t => t.id === 't1');
    assert.equal(updatedT1.waiting, true);
    assert.equal(updatedT1.waitingFor, '原厂林工');
    assert.equal(updatedT1.followUp, '2026-12-24');

    // Cross-project privacy gate blocks scoped mutation into private project
    const privRes = await h.api('/api/actions/task.postpone', {
      method: 'POST',
      body: {
        baseRevision: waitJson.revision,
        scopeProjectId: 'p1',
        input: { taskId: 't_priv', targetDate: '2026-12-25' },
      },
    });
    assert.equal(privRes.status, 403);

    // Agent Bearer token must obey B1 direct_write_disabled gate
    const rot = await (await h.api('/api/settings/agent/token', { method: 'POST', body: {} })).json();
    assert.ok(rot.token);
    const bearerDenied = await h.api('/api/actions/note.create', {
      method: 'POST',
      cookie: false,
      headers: { Authorization: `Bearer ${rot.token}` },
      body: { baseRevision: waitJson.revision, input: { text: '测试外部调用', category: '其他' } },
    });
    assert.equal(bearerDenied.status, 403);

    // Enable direct write -> Bearer action succeeds & version bumps
    await h.api('/api/settings/agent', { method: 'POST', body: { directWriteEnabled: true } });
    const bearerOk = await h.api('/api/actions/note.create', {
      method: 'POST',
      cookie: false,
      headers: { Authorization: `Bearer ${rot.token}` },
      body: { baseRevision: waitJson.revision, input: { text: '外部 CLI 写入随手记', category: '客户沟通', projectId: 'p1' } },
    });
    assert.equal(bearerOk.status, 200);
    const v2 = await (await h.api('/api/state/version')).json();
    assert.equal(v2.revision, waitJson.revision + 1);
  } finally {
    await h.cleanup();
  }
});

test('V2.4 Context Awareness: hydrates focused task, protects private projects, omits raw selection from history, verifies links', async () => {
  const h = await setupHarness(() => ({
    reply: '建议先把「园区双活存储项目」的星号条款拆成两步完成。',
    suggestions: [
      {
        type: 'update_task',
        taskId: 't1',
        priority: '高',
        due: '2026-12-23',
      },
    ],
  }));

  try {
    await h.seed({
      projects: [
        { id: 'p1', name: '园区双活存储项目', type: '技术标书撰写', stage: '标书编制', status: 'active' },
        {
          id: 'p_secret',
          name: '绝密求职计划',
          type: '客户方案交流',
          stage: '需求调研',
          status: 'active',
          aiScopePolicy: { forbidCrossProject: true, excludeFromGlobalAi: true },
        },
      ],
      tasks: [
        { id: 't1', projectId: 'p1', title: '核对双活存储星号条款', status: 'doing', priority: '高', due: '2026-12-22' },
        { id: 't_secret', projectId: 'p_secret', title: '修改秘密外企简历', status: 'todo', priority: '高', due: '2026-12-23' },
      ],
      notes: [],
      events: [],
      inbox: [],
    });

    // 1. Focused normal task + selectionText in global chat
    const uniqueSelection = '这是一段仅用于本轮改写而不应该落盘到历史里的敏感选区文字XYZ998';
    const res1 = await h.api('/api/extra/chat', {
      method: 'POST',
      body: {
        projectId: '',
        message: '帮我看看这个任务怎么拆',
        uiContext: {
          view: 'tasks',
          filters: { groupBy: 'time', scope: 'open' },
          focused: { kind: 'task', id: 't1', label: '核对双活存储星号条款' },
        },
        selectionText: uniqueSelection,
      },
    });
    assert.equal(res1.status, 200);
    const j1 = await res1.json();
    assert.ok(Array.isArray(j1.relatedLinks));
    assert.ok(j1.relatedLinks.some(l => l.kind === 'task' && l.id === 't1'), 'should return verified task link');
    assert.ok(j1.relatedLinks.some(l => l.kind === 'project' && l.id === 'p1'), 'should return verified project link');

    // Verify upstream Hermes received hydrated screenContext & selectionText
    const upstream1 = h.capturedBodies[0];
    const sys1 = upstream1.messages[0].content;
    const usr1 = upstream1.messages[upstream1.messages.length - 1].content;
    assert.ok(sys1.includes('"screenContext"'));
    assert.ok(sys1.includes('核对双活存储星号条款'));
    assert.ok(usr1.includes(uniqueSelection));

    // Verify persisted history does NOT store raw selectionText (only compact summary tag)
    const hist1 = await (await h.api('/api/extra/chat?projectId=')).json();
    const joinedHist = JSON.stringify(hist1.messages || []);
    assert.equal(joinedHist.includes('XYZ998'), false, 'raw selectionText must NOT persist in history');
    assert.ok(joinedHist.includes('页面选区'), 'compact selection tag should persist');

    // 2. Privacy redline: focusing a task inside an excludeFromGlobalAi project MUST be blocked in global chat
    const res2 = await h.api('/api/extra/chat', {
      method: 'POST',
      body: {
        projectId: '',
        message: '总结一下这个聚焦项',
        uiContext: {
          view: 'tasks',
          focused: { kind: 'task', id: 't_secret', label: '修改秘密外企简历' },
        },
      },
    });
    assert.equal(res2.status, 200);
    const upstream2 = h.capturedBodies[1];
    const sys2 = upstream2.messages[0].content;
    assert.equal(sys2.includes('修改秘密外企简历'), false, 'private task title must NOT leak into global system prompt');
    assert.equal(sys2.includes('绝密求职计划'), false, 'private project name must NOT leak into global system prompt');
    assert.ok(sys2.includes('隐私隔离'), 'system prompt should note privacy block');

    // 3. Unsaved weekly review excerpt must be hydrated into screenContext so AI sees live review
    const res3 = await h.api('/api/extra/chat', {
      method: 'POST',
      body: {
        projectId: '',
        message: '把本周复盘精简成3条',
        uiContext: {
          view: 'review',
          focused: {
            kind: 'review',
            id: 'weekly:2026-12-21',
            label: '2026-12-21 ~ 2026-12-27',
            excerpt: '# 周报复盘\n## 一、本周完成事项\n- 完成双活存储方案对齐',
          },
        },
      },
    });
    assert.equal(res3.status, 200);
    const upstream3 = h.capturedBodies[2];
    const sys3 = upstream3.messages[0].content;
    assert.ok(sys3.includes('完成双活存储方案对齐'), 'unsaved review excerpt must reach upstream system prompt');
  } finally {
    await h.cleanup();
  }
});

test('V2.4 Change Receipt & Safe Undo: structured diff entries, persistence without polluting LLM history, exact undo, and 409 guard after newer writes', async () => {
  let turn = 0;
  const h = await setupHarness(() => {
    turn += 1;
    if (turn === 1) {
      return {
        reply: '已整理 2 条待确认建议：调整截止日并补记一条随手记。',
        suggestions: [
          { type: 'update_task', taskId: 't1', priority: '高', due: '2026-12-25', waiting: true, waitingFor: '原厂林工' },
          { type: 'create_note', projectId: 'p1', category: '客户沟通', text: '客户口头确认双活维保按 5 年核算' },
        ],
      };
    }
    return {
      reply: '已整理第 2 轮建议。',
      suggestions: [
        { type: 'create_task', projectId: 'p1', title: '核对 5 年维保报价明细', priority: '中', due: '2026-12-26' },
      ],
    };
  });

  try {
    await h.seed({
      projects: [
        { id: 'p1', name: '园区双活存储项目', type: '技术标书撰写', stage: '标书编制', status: 'active' },
      ],
      tasks: [
        { id: 't1', projectId: 'p1', title: '核对星号条款', status: 'todo', priority: '中', due: '2026-12-20', waiting: false, waitingFor: '' },
      ],
      notes: [],
      events: [],
      inbox: [],
    });

    // Turn 1: generate 2 suggestions
    const chatRes = await h.api('/api/extra/chat', {
      method: 'POST',
      body: { projectId: '', message: '帮我更新一下进度' },
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.equal(chatJson.inbox.length, 2);
    const ids = chatJson.inbox.map(i => i.id);

    // Confirm both items in one batch
    const confirmRes = await h.api('/api/extra/inbox/confirm', {
      method: 'POST',
      body: { revision: chatJson.state.revision, ids, projectId: '' },
    });
    assert.equal(confirmRes.status, 200);
    const confirmJson = await confirmRes.json();
    const batch = confirmJson.changeBatch;
    assert.ok(batch && batch.batchId, 'confirm must return changeBatch');
    assert.equal(batch.canUndo, true);
    assert.equal(batch.undone, false);
    assert.equal(batch.entries.length, 2);

    const updEntry = batch.entries.find(e => e.op === 'update' && e.entity === 'task');
    const noteEntry = batch.entries.find(e => e.op === 'create' && e.entity === 'note');
    assert.ok(updEntry, 'should contain task update entry');
    assert.ok(noteEntry, 'should contain note create entry');
    assert.ok(updEntry.changes.some(c => c.label === '优先级' && c.before === '中' && c.after === '高'));
    assert.ok(updEntry.changes.some(c => c.label === '截止日期' && c.before === '2026-12-20' && c.after === '2026-12-25'));
    assert.equal(confirmJson.state.tasks.find(t => t.id === 't1').due, '2026-12-25');
    assert.equal(confirmJson.state.notes.length, 1);

    // Persisted in GET /api/extra/chat and GET /api/extra/changes
    const getChat = await (await h.api('/api/extra/chat?projectId=')).json();
    assert.equal(getChat.changeBatches.length, 1);
    assert.equal(getChat.changeBatches[0].batchId, batch.batchId);
    assert.equal(getChat.changeBatches[0].canUndo, true);

    const getChanges = await (await h.api('/api/extra/changes?projectId=')).json();
    assert.equal(getChanges.ok, true);
    assert.equal(getChanges.batches.length, 1);

    // Undo batch -> restores t1 exact old fields & deletes created note, bumps revision
    const undoRes = await h.api('/api/extra/inbox/undo', {
      method: 'POST',
      body: { batchId: batch.batchId },
    });
    assert.equal(undoRes.status, 200);
    const undoJson = await undoRes.json();
    assert.equal(undoJson.ok, true);
    assert.equal(undoJson.batch.undone, true);
    assert.equal(undoJson.batch.canUndo, false);
    assert.equal(undoJson.state.revision, batch.afterRevision + 1);
    const restoredT1 = undoJson.state.tasks.find(t => t.id === 't1');
    assert.equal(restoredT1.priority, '中');
    assert.equal(restoredT1.due, '2026-12-20');
    assert.equal(restoredT1.waiting, false);
    assert.equal(undoJson.state.notes.length, 0);

    // Idempotent second undo returns 200 without re-mutating
    const undoAgain = await h.api('/api/extra/inbox/undo', {
      method: 'POST',
      body: { batchId: batch.batchId },
    });
    assert.equal(undoAgain.status, 200);
    const undoAgainJson = await undoAgain.json();
    assert.equal(undoAgainJson.idempotent, true);

    // Turn 2: confirm a new task, ensure receipt cards are NOT injected into upstream LLM messages
    const chat2 = await (await h.api('/api/extra/chat', {
      method: 'POST',
      body: { projectId: '', message: '再加个核对报价的任务' },
    })).json();
    const upstreamTurn2 = JSON.stringify(h.capturedBodies[1].messages);
    assert.equal(upstreamTurn2.includes(batch.batchId), false, 'receipt batch must NOT leak into LLM upstream history');

    const conf2 = await (await h.api('/api/extra/inbox/confirm', {
      method: 'POST',
      body: { revision: chat2.state.revision, ids: chat2.inbox.map(i => i.id), projectId: '' },
    })).json();
    const batch2 = conf2.changeBatch;
    assert.equal(batch2.canUndo, true);

    // Now simulate a newer external/manual write advancing state revision -> undo MUST be blocked with 409!
    const extRes = await h.api('/api/actions/note.create', {
      method: 'POST',
      body: { baseRevision: conf2.state.revision, input: { text: '后续手工记的一条', category: '其他' } },
    });
    assert.equal(extRes.status, 200);

    const blockedUndo = await h.api('/api/extra/inbox/undo', {
      method: 'POST',
      body: { batchId: batch2.batchId },
    });
    assert.equal(blockedUndo.status, 409);
    const blockedJson = await blockedUndo.json();
    assert.equal(blockedJson.error.code, 'undo_revision_moved');

    // GET /api/extra/changes must now report canUndo: false for batch2
    const changesAfter = await (await h.api('/api/extra/changes?projectId=')).json();
    const b2View = changesAfter.batches.find(b => b.batchId === batch2.batchId);
    assert.equal(b2View.canUndo, false);
  } finally {
    await h.cleanup();
  }
});

test('V2.4.2 Global console sees non-private activeProjects/openTasks/modules, supports update_task module & title with diff/undo, and blocks private targets', async () => {
  const h = await setupHarness(() => ({
    reply: '已按语义将未归类任务分到「技术」模块，并屏蔽隐私项目。',
    suggestions: [
      {
        type: 'update_task',
        taskId: 't_pub',
        module: '技术',
        title: '双活存储星号条款逐条复核',
      },
      {
        type: 'update_task',
        taskId: 't_priv',
        module: '求职',
      },
    ],
  }));

  try {
    await h.seed({
      revision: 0,
      projects: [
        {
          id: 'p_pub',
          name: '示例园区存储扩容',
          type: '技术标书撰写',
          stage: '标书编制',
          status: 'active',
          client: '秘密客户名不可泄漏',
          owner: '秘密负责人不可泄漏',
          progress: '已完成初稿',
        },
        {
          id: 'p_priv',
          name: '私密求职计划',
          type: '总结',
          stage: '材料收集',
          status: 'active',
          aiScopePolicy: { forbidCrossProject: true, excludeFromGlobalAi: true },
        },
      ],
      tasks: [
        { id: 't_pub', projectId: 'p_pub', title: '核对星号条款', module: '', status: 'doing', priority: '高' },
        { id: 't_pub_existing', projectId: 'p_pub', title: '商务报价盖章', module: '商务', status: 'todo', priority: '中' },
        { id: 't_priv', projectId: 'p_priv', title: '私密简历修改', module: '', status: 'todo', priority: '中' },
      ],
      notes: [
        { id: 'n_pub', projectId: 'p_pub', text: '项目私密随手记不自动进全局', category: '客户沟通' },
      ],
      events: [],
      inbox: [],
    });

    const chatRes = await h.api('/api/extra/chat', {
      method: 'POST',
      body: { projectId: '', message: '帮我把所有在手项目的未归类任务按模块归类' },
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();

    // Verify controlled context in upstream prompt
    const sysPrompt = h.capturedBodies[0].messages[0].content;
    assert.match(sysPrompt, /示例园区存储扩容/);
    assert.match(sysPrompt, /核对星号条款/);
    assert.match(sysPrompt, /"商务"/);
    assert.doesNotMatch(sysPrompt, /私密求职计划|p_priv|私密简历修改|t_priv/);
    assert.doesNotMatch(sysPrompt, /秘密客户名不可泄漏|秘密负责人不可泄漏|项目私密随手记不自动进全局/);

    // Only the non-private update_task enters inbox; private project task suggestion MUST be filtered
    assert.equal(chatJson.inbox.length, 1);
    const item = chatJson.inbox[0];
    assert.equal(item.type, 'update_task');
    assert.equal(item.payload.taskId, 't_pub');
    assert.equal(item.payload.module, '技术');
    assert.equal(item.payload.title, '双活存储星号条款逐条复核');
    assert.ok(item.changes.some(c => c.field === 'module' && c.label === '模块' && c.beforeLabel === '' && c.afterLabel === '技术'));
    assert.ok(item.changes.some(c => c.field === 'title' && c.label === '标题' && c.afterLabel === '双活存储星号条款逐条复核'));

    // Edit inbox item inline to adjust module before confirming
    const editRes = await h.api('/api/extra/inbox/update', {
      method: 'POST',
      body: {
        revision: chatJson.state.revision,
        id: item.id,
        payload: { module: '技术方案', title: '双活存储星号条款终审' },
      },
    });
    assert.equal(editRes.status, 200);
    const editJson = await editRes.json();
    assert.equal(editJson.item.payload.module, '技术方案');

    // Confirm and verify SQLite state + receipt batch
    const confRes = await h.api('/api/extra/inbox/confirm', {
      method: 'POST',
      body: { revision: editJson.state.revision, ids: [item.id], projectId: '' },
    });
    assert.equal(confRes.status, 200);
    const confJson = await confRes.json();
    const updatedTask = confJson.state.tasks.find(t => t.id === 't_pub');
    assert.equal(updatedTask.module, '技术方案');
    assert.equal(updatedTask.title, '双活存储星号条款终审');
    assert.ok(confJson.changeBatch.entries[0].changes.some(c => c.label === '模块' && c.after === '技术方案'));

    // Undo and verify exact revert of module & title
    const undoRes = await h.api('/api/extra/inbox/undo', {
      method: 'POST',
      body: { batchId: confJson.changeBatch.batchId },
    });
    assert.equal(undoRes.status, 200);
    const undoJson = await undoRes.json();
    const revertedTask = undoJson.state.tasks.find(t => t.id === 't_pub');
    assert.equal(revertedTask.module, '');
    assert.equal(revertedTask.title, '核对星号条款');
  } finally {
    await h.cleanup();
  }
});
