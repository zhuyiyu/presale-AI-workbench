import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './server.mjs';

async function startTestApp(seedState, mockResponder) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-today-policy-'));
  const passFile = join(dir, 'pass.txt');
  const pass = 'today-policy-test-passphrase-at-least-24-chars';
  writeFileSync(passFile, pass + '\n');

  const savedEnv = {
    WB_PASSWORD_FILE: process.env.WB_PASSWORD_FILE,
    WB_MODE: process.env.WB_MODE,
    HERMES_URL: process.env.HERMES_URL,
    HERMES_TOKEN: process.env.HERMES_TOKEN,
    WB_NEWS_DELIVERY: process.env.WB_NEWS_DELIVERY,
  };
  const mockUrl = 'http://127.0.0.1:19996';
  process.env.WB_PASSWORD_FILE = passFile;
  process.env.WB_MODE = 'uat';
  process.env.HERMES_URL = mockUrl;
  process.env.HERMES_TOKEN = 'test-today-policy-token';
  process.env.WB_NEWS_DELIVERY = 'disabled';

  const origFetch = globalThis.fetch;
  const captured = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(mockUrl)) {
      const parsedBody = JSON.parse(init.body);
      captured.push(parsedBody);
      const replyObj = mockResponder(parsedBody, captured.length);
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: JSON.stringify(replyObj) } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return origFetch(url, init);
  };

  const server = createApp(dir);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const loginRes = await origFetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: pass }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  const api = async (path, method = 'GET', body) => {
    const res = await origFetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Cookie: cookie,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = res.status === 204 ? null : await res.json();
    return { status: res.status, json };
  };

  const seed = await api('/api/state', 'POST', { revision: 0, state: { revision: 0, ...seedState } });
  assert.equal(seed.status, 200);

  return {
    api,
    captured,
    async close() {
      globalThis.fetch = origFetch;
      await new Promise(resolve => server.close(resolve));
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('today generation enforces anti-clutter hard gates, dedup, caps, update_task confirm, and same-day overwrite', async () => {
  const seed = {
    projects: [
      { id: 'p1', num: 1, name: '智算网络扩容', type: '客户方案交流', stage: '方案编制', status: 'active', priority: '高', risk: '中', due: '2026-12-28' },
      { id: 'p2', num: 2, name: '医院双活标书', type: '技术标书撰写', stage: '标书编制', status: 'active', priority: '高', risk: '高', bidDue: '2026-12-23' },
    ],
    tasks: [
      { id: 't1', projectId: 'p1', title: '确认 100G 光模块型号', status: 'todo', priority: '中', due: '2026-12-19' },
      { id: 't2', projectId: 'p1', title: '整理核心交换机报价清单', status: 'todo', priority: '低', due: '2026-12-29' },
    ],
    notes: [],
    events: [],
    inbox: [],
    settings: {},
  };

  let callMode = 'flood';
  const app = await startTestApp(seed, () => {
    if (callMode === 'chat') {
      return {
        reply: '已按要求生成会议日程建议',
        suggestions: [
          { type: 'create_event', title: '客户评审会', date: '2026-12-22', start: '15:00', end: '16:00', projectId: 'p1' },
        ],
      };
    }
    if (callMode === 'flood') {
      return {
        reply: '先说结论：优先顺延光模块任务并补齐医院双活待办。',
        suggestions: [
          { type: 'top3', taskIds: ['t1', 't2'] },
          { type: 'top3', taskIds: ['t2'] }, // 2nd top3 must be dropped
          { type: 'create_event', title: '自动时间块 10:00 写方案', date: '2026-12-21', start: '10:00', end: '11:00', projectId: 'p1' }, // blocked
          { type: 'decompose_tasks', projectId: 'p1', tasks: [{ title: '零碎子任务1' }] }, // blocked
          { type: 'create_note', projectId: 'p1', text: '冗余随手记', category: '其他' }, // blocked
          { type: 'update_task', taskId: 't1', priority: '高', due: '2026-12-22', waiting: true, waitingFor: '厂商渠道', followUp: '2026-12-22' },
          { type: 'create_task', projectId: 'p1', title: '整理核心交换机报价清单', priority: '高' }, // duplicate of open task t2 -> blocked!
          { type: 'create_task', projectId: 'p2', title: '催厂商盖章授权函', priority: '高', due: '2026-12-22', scheduledDate: '2026-12-21', scheduledStart: '14:00', scheduledEnd: '15:00' },
          { type: 'create_task', projectId: 'p2', title: '核对商务偏离表', priority: '高', due: '2026-12-22' },
          { type: 'create_task', projectId: 'p2', title: '第三条补建任务应被上限拦掉', priority: '中' }, // 3rd create_task -> blocked
        ],
      };
    }
    return {
      reply: '已刷新今日建议。',
      suggestions: [
        { type: 'top3', taskIds: ['t1'] },
      ],
    };
  });

  try {
    // 1. Add a chat suggestion first to ensure same-day today overwrite never deletes chat suggestions
    callMode = 'chat';
    const chatRes = await app.api('/api/extra/chat', 'POST', { projectId: '', message: '明天下午3点建一个客户评审会日程' });
    assert.equal(chatRes.status, 200);
    assert.equal(chatRes.json.suggestions.length, 1);
    assert.equal(chatRes.json.suggestions[0].type, 'create_event');
    const chatItemId = chatRes.json.suggestions[0].id;

    // 2. Run first 'today' generation with noisy model output
    callMode = 'flood';
    const gen1 = await app.api('/api/extra/generate', 'POST', { projectId: '', kind: 'today' });
    assert.equal(gen1.status, 200);

    // Verify context includes otherOpenTasks, projectsWithoutOpenTasks, pendingInbox
    const sysPrompt = app.captured[1].messages[0].content;
    assert.match(sysPrompt, /otherOpenTasks/);
    assert.match(sysPrompt, /整理核心交换机报价清单/);
    assert.match(sysPrompt, /projectsWithoutOpenTasks/);
    assert.match(sysPrompt, /医院双活标书/);
    assert.match(sysPrompt, /pendingInbox/);

    // Verify hard gates: only 1 top3 + 1 update_task + 2 non-duplicate create_task = 4 max
    const types1 = gen1.json.suggestions.map(i => i.type);
    assert.deepEqual(types1, ['top3', 'update_task', 'create_task', 'create_task']);
    assert.ok(gen1.json.filteredCount >= 5);

    // Auto-scheduled time fields on create_task must be stripped when allowAutoSchedule=false
    const createdGapTask = gen1.json.suggestions.find(i => i.type === 'create_task' && i.payload.title === '催厂商盖章授权函');
    assert.ok(createdGapTask);
    assert.equal(createdGapTask.payload.scheduledDate, '');
    assert.equal(createdGapTask.payload.scheduledStart, '');

    // Verify update_task card has diff preview and confirm mutates existing task without adding new task
    const updateCard = gen1.json.suggestions.find(i => i.type === 'update_task');
    assert.ok(updateCard);
    assert.match(updateCard.summary, /截止日期：2026-12-19 → 2026-12-22/);
    assert.match(updateCard.summary, /优先级：中 → 高/);

    const confirmRes = await app.api('/api/extra/inbox/confirm', 'POST', {
      revision: gen1.json.state.revision,
      ids: [updateCard.id],
    });
    assert.equal(confirmRes.status, 200);
    const stateAfterConfirm = confirmRes.json.state;
    assert.equal(stateAfterConfirm.tasks.length, 2, 'update_task must not create a new task');
    const updatedT1 = stateAfterConfirm.tasks.find(t => t.id === 't1');
    assert.equal(updatedT1.priority, '高');
    assert.equal(updatedT1.due, '2026-12-22');
    assert.equal(updatedT1.waiting, true);
    assert.equal(updatedT1.waitingFor, '厂商渠道');

    // 3. Click 'today' again on the same day -> replaces old pending today cards, keeps chat card
    callMode = 'refresh';
    const gen2 = await app.api('/api/extra/generate', 'POST', { projectId: '', kind: 'today' });
    assert.equal(gen2.status, 200);
    assert.equal(gen2.json.replacedCount, 3, 'should replace the 3 remaining pending today cards');
    assert.equal(gen2.json.suggestions.length, 1);
    const remainingInbox = gen2.json.state.inbox;
    assert.equal(remainingInbox.length, 2, 'only 1 chat card + 1 fresh today card remain');
    assert.ok(remainingInbox.some(i => i.id === chatItemId), 'chat suggestion preserved');
  } finally {
    await app.close();
  }
});

test('todayPolicy switches control task adjustment, gap task creation, and auto-schedule in project_followup', async () => {
  const seed = {
    projects: [
      { id: 'p1', num: 1, name: '医疗云方案', type: '客户方案交流', stage: '方案编制', status: 'active' },
    ],
    tasks: [
      { id: 't1', projectId: 'p1', title: '确认方案边界', status: 'todo', priority: '中', due: '2026-12-20' },
    ],
    notes: [],
    events: [],
    inbox: [],
    settings: {
      todayPolicy: {
        allowTaskAdjust: false,
        allowGapCreateTask: false,
        allowAutoSchedule: false,
      },
    },
  };

  const app = await startTestApp(seed, body => {
    const userText = String(body.messages[body.messages.length - 1].content || '');
    if (userText.includes('今日建议')) {
      return {
        reply: '仅聚焦 TOP3',
        suggestions: [
          { type: 'top3', taskIds: ['t1'] },
          { type: 'update_task', taskId: 't1', priority: '高' },
          { type: 'create_task', projectId: 'p1', title: '兜底新任务' },
        ],
      };
    }
    return {
      reply: '项目跟进建议',
      suggestions: [
        { type: 'create_event', projectId: 'p1', title: '自动排的写方案时间块', date: '2026-12-22', start: '09:00', end: '10:30' },
        { type: 'project_progress', projectId: 'p1', nextStep: '周三发客户确认' },
      ],
    };
  });

  try {
    // 1. With allowTaskAdjust=false & allowGapCreateTask=false, today only emits top3
    const genToday = await app.api('/api/extra/generate', 'POST', { projectId: '', kind: 'today' });
    assert.equal(genToday.status, 200);
    assert.deepEqual(genToday.json.suggestions.map(s => s.type), ['top3']);

    // 2. With allowAutoSchedule=false, project_followup blocks create_event
    const genFollowOff = await app.api('/api/extra/generate', 'POST', { projectId: 'p1', kind: 'project_followup' });
    assert.equal(genFollowOff.status, 200);
    assert.deepEqual(genFollowOff.json.suggestions.map(s => s.type), ['project_progress']);

    // 3. Turn allowAutoSchedule=true -> project_followup now permits create_event
    const cur = genFollowOff.json.state;
    cur.settings.todayPolicy.allowAutoSchedule = true;
    const saved = await app.api('/api/state', 'POST', { revision: cur.revision, state: cur });
    assert.equal(saved.status, 200);

    const genFollowOn = await app.api('/api/extra/generate', 'POST', { projectId: 'p1', kind: 'project_followup' });
    assert.equal(genFollowOn.status, 200);
    assert.deepEqual(genFollowOn.json.suggestions.map(s => s.type), ['create_event', 'project_progress']);
  } finally {
    await app.close();
  }
});
