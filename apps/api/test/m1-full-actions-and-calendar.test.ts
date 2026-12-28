import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiApp } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

test('M1 Task 1.1: Full business Actions (projects, tasks, events, notes, docs, inbox, admin, settings)', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'boss', password: 'BossPassword!1', role: 'super_admin' });
  const tokSa = createUserApiToken(db, {
    userId: sa.id,
    name: 'sa-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const { app } = createApiApp({ db, edition: 'enterprise' });

  const postAction = async (name: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ via: 'web', payload, ...extra }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  // 1. Project lifecycle: create -> update_progress -> archive -> restore
  const pCreate = await postAction('project.create', { name: '数据中心双活改造', client: '某医院' });
  assert.equal(pCreate.status, 200);
  const projectId = ((pCreate.body.data as Record<string, unknown>).project as { id: string }).id;

  const pProg = await postAction('project.update_progress', {
    id: projectId,
    baseVersion: 1,
    stage: '标书编制',
    progressSummary: '已完成架构选型',
    nextStep: '核对星号条款',
    risk: '高',
  });
  assert.equal(pProg.status, 200);
  assert.equal(((pProg.body.data as Record<string, unknown>).project as { stage: string }).stage, '标书编制');

  const pArch = await postAction('project.archive', { id: projectId, baseVersion: 2, archived: true });
  assert.equal(pArch.status, 200);
  assert.equal(((pArch.body.data as Record<string, unknown>).project as { status: string }).status, 'archived');

  // Restore back to active
  await postAction('project.archive', { id: projectId, baseVersion: 3, archived: false });

  // 2. Task lifecycle: create -> toggle_done -> postpone -> to_waiting -> schedule_block -> set_top3
  const tCreate = await postAction('task.create', {
    projectId,
    title: '输出双活拓扑图',
    dueDate: '2026-12-25',
    priority: '高',
  });
  assert.equal(tCreate.status, 200);
  const taskId = ((tCreate.body.data as Record<string, unknown>).task as { id: string }).id;

  const tDone = await postAction('task.toggle_done', { id: taskId, baseVersion: 1 });
  assert.equal(tDone.status, 200);
  assert.equal(((tDone.body.data as Record<string, unknown>).task as { status: string }).status, 'done');

  const tUndone = await postAction('task.toggle_done', { id: taskId, baseVersion: 2, done: false });
  assert.equal(tUndone.status, 200);
  assert.equal(((tUndone.body.data as Record<string, unknown>).task as { status: string }).status, 'todo');

  const tPost = await postAction('task.postpone', { id: taskId, baseVersion: 3, dueDate: '2026-12-28' });
  assert.equal(tPost.status, 200);
  assert.equal(((tPost.body.data as Record<string, unknown>).task as { due_date: string }).due_date, '2026-12-28');

  const tWait = await postAction('task.to_waiting', {
    id: taskId,
    baseVersion: 4,
    waitingFor: '张主任确认机房空间',
    followUpDate: '2026-12-26',
  });
  assert.equal(tWait.status, 200);
  const waitTask = (tWait.body.data as Record<string, unknown>).task as {
    status: string;
    waiting_for: string;
    follow_up_date: string;
  };
  assert.equal(waitTask.status, 'waiting');
  assert.equal(waitTask.waiting_for, '张主任确认机房空间');
  assert.equal(waitTask.follow_up_date, '2026-12-26');

  const tSched = await postAction('task.schedule_block', {
    id: taskId,
    baseVersion: 5,
    scheduledDate: '2026-12-25',
    scheduledStart: '14:00',
    scheduledEnd: '15:30',
  });
  assert.equal(tSched.status, 200);
  assert.equal(((tSched.body.data as Record<string, unknown>).task as { scheduled_date: string }).scheduled_date, '2026-12-25');

  const tTop3 = await postAction('task.set_top3', { id: taskId, baseVersion: 6, date: '2026-12-24', pinned: true });
  assert.equal(tTop3.status, 200);
  assert.equal(((tTop3.body.data as Record<string, unknown>).task as { pinned_top3_date: string }).pinned_top3_date, '2026-12-24');

  // 3. Event move
  const eCreate = await postAction('event.create', {
    projectId,
    title: '架构评审会',
    startDate: '2026-12-25',
    startTime: '10:00',
    endTime: '11:00',
  });
  const eventId = ((eCreate.body.data as Record<string, unknown>).event as { id: string }).id;
  const eMove = await postAction('event.move', {
    id: eventId,
    baseVersion: 1,
    startDate: '2026-12-26',
    startTime: '15:00',
    endTime: '16:00',
  });
  assert.equal(eMove.status, 200);
  assert.equal(((eMove.body.data as Record<string, unknown>).event as { start_date: string }).start_date, '2026-12-26');

  // 4. Notes CRUD + undo
  const nCreate = await postAction('note.create', {
    projectId,
    category: '客户沟通',
    content: '要求 5 年原厂维保',
    pinned: true,
  });
  assert.equal(nCreate.status, 200);
  const noteId = ((nCreate.body.data as Record<string, unknown>).note as { id: string }).id;

  const nUpdate = await postAction('note.update', {
    id: noteId,
    baseVersion: 1,
    content: '要求 5 年原厂全闪维保',
  });
  assert.equal(nUpdate.status, 200);
  const noteUndo = await postAction('inbox.undo', { batchId: nUpdate.body.batchId });
  assert.equal(noteUndo.status, 200);
  const noteRow = db.prepare('SELECT content, version FROM notes WHERE id = ?').get(noteId) as {
    content: string;
    version: number;
  };
  assert.equal(noteRow.content, '要求 5 年原厂维保');
  assert.equal(noteRow.version, 3);

  // 5. Document save + 409 optimistic lock + undo
  const d1 = await postAction('doc.save', { projectId, markdown: '# 方案 v1', baseVersion: 0 });
  assert.equal(d1.status, 200);
  const dConflict = await postAction('doc.save', { projectId, markdown: '# 冲突', baseVersion: 0 });
  assert.equal(dConflict.status, 409);
  const d2 = await postAction('doc.save', { projectId, markdown: '# 方案 v2', baseVersion: 1 });
  assert.equal(d2.status, 200);
  const dUndo = await postAction('inbox.undo', { batchId: d2.body.batchId });
  assert.equal(dUndo.status, 200);

  // 6. Inbox propose -> update -> confirm -> undo; and propose -> ignore
  const p1 = await postAction('inbox.propose', {
    projectId,
    targetAction: 'task.create',
    payload: { projectId, title: '建议草稿任务' },
    summaryZh: '补充建议任务',
  });
  const ibxId = ((p1.body.data as Record<string, unknown>).suggestion as { id: string }).id;
  const pUpd = await postAction('inbox.update', {
    id: ibxId,
    payload: { projectId, title: '编辑后的建议任务' },
    summaryZh: '编辑后的建议',
  });
  assert.equal(pUpd.status, 200);

  const pConf = await postAction('inbox.confirm', { id: ibxId });
  assert.equal(pConf.status, 200);
  assert.ok(pConf.body.batchId);
  const confirmedTaskId = (((pConf.body.data as Record<string, unknown>).applied as Record<string, unknown>).task as { id: string }).id;
  assert.ok(db.prepare('SELECT id FROM tasks WHERE id = ?').get(confirmedTaskId));

  const p2 = await postAction('inbox.propose', {
    targetAction: 'task.create',
    payload: { title: '将忽略的建议' },
  });
  const ibx2Id = ((p2.body.data as Record<string, unknown>).suggestion as { id: string }).id;
  const pIgn = await postAction('inbox.ignore', { id: ibx2Id });
  assert.equal(pIgn.status, 200);

  // 7. Admin user create/set_policy/update_role/toggle_status + token create/revoke + settings update
  const uCreate = await postAction('admin.user.create', {
    username: 'member_x',
    displayName: '成员X',
    password: 'MemberPassword!1',
    role: 'member',
  });
  assert.equal(uCreate.status, 200);
  const memberId = ((uCreate.body.data as Record<string, unknown>).user as { id: string }).id;

  // Trying to enable hostMemory on member MUST be stripped silently to false
  const uPol = await postAction('admin.user.set_policy', {
    userId: memberId,
    moduleFlags: { news: false },
    aiPolicy: { hostMemory: true, hostDocs: true, dailyLimit: 50 },
  });
  assert.equal(uPol.status, 200);
  const polUser = (uPol.body.data as Record<string, unknown>).user as {
    moduleFlags: { news: boolean };
    aiPolicy: { hostMemory: boolean; hostDocs: boolean; dailyLimit: number };
  };
  assert.equal(polUser.moduleFlags.news, false);
  assert.equal(polUser.aiPolicy.hostMemory, false);
  assert.equal(polUser.aiPolicy.hostDocs, false);
  assert.equal(polUser.aiPolicy.dailyLimit, 50);

  const uRole = await postAction('admin.user.update_role', { userId: memberId, role: 'admin' });
  assert.equal(uRole.status, 200);
  const uDis = await postAction('admin.user.toggle_status', { userId: memberId, status: 'disabled' });
  assert.equal(uDis.status, 200);

  const tokCreate = await postAction('user.token.create', {
    name: 'Widget Token',
    scopes: ['widget:rw'],
    allowDirectWrite: true,
  });
  assert.equal(tokCreate.status, 200);
  const createdTokId = ((tokCreate.body.data as Record<string, unknown>).token as { id: string }).id;
  const tokRevoke = await postAction('user.token.revoke', { tokenId: createdTokId });
  assert.equal(tokRevoke.status, 200);

  const setUpd = await postAction('user.settings.update', {
    key: 'reminders',
    value: { staleDays: 5, nearDueDays: 2 },
  });
  assert.equal(setUpd.status, 200);

  // Admin read endpoints
  const adminUsersRes = await app.request('http://127.0.0.1/api/admin/users', {
    headers: { authorization: `Bearer ${tokSa.plainToken}` },
  });
  assert.equal(adminUsersRes.status, 200);
  const adminUsersBody = (await adminUsersRes.json()) as { users: unknown[] };
  assert.equal(adminUsersBody.users.length, 2);

  const auditRes = await app.request('http://127.0.0.1/api/admin/audit-logs?limit=10', {
    headers: { authorization: `Bearer ${tokSa.plainToken}` },
  });
  assert.equal(auditRes.status, 200);
  const auditBody = (await auditRes.json()) as { logs: unknown[] };
  assert.ok(auditBody.logs.length > 0);

  db.close();
});

test('M1 Task 1.2: Calendar range (RRULE expansion + task blocks + privacy filter), NL parse + conflict detection + AI relay + Widget bootstrap', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const member = createUser(db, { username: 'alice', password: 'AlicePassword!1', role: 'member' });
  const tok = createUserApiToken(db, {
    userId: member.id,
    name: 'alice-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const widgetTok = createUserApiToken(db, {
    userId: member.id,
    name: 'alice-widget',
    scopes: ['widget:rw'],
    allowDirectWrite: true,
  });

  const { app, actionEngine, relayBridge } = createApiApp({ db });
  const actor = {
    userId: member.id,
    username: member.username,
    displayName: member.displayName,
    role: member.role,
    status: member.status,
    moduleFlags: member.moduleFlags,
    aiPolicy: member.aiPolicy,
    authType: 'session' as const,
    allowDirectWrite: true,
  };

  const pNormal = actionEngine.execute({
    actionName: 'project.create',
    actor,
    payload: { name: '华东医院存储扩容' },
  });
  const pNormalId = (pNormal.data.project as { id: string }).id;

  const pIso = actionEngine.execute({
    actionName: 'project.create',
    actor,
    payload: { name: '保密标段', aiScopePolicy: 'isolated' },
  });
  const pIsoId = (pIso.data.project as { id: string }).id;

  // Create recurring weekly Monday meeting + isolated event + scheduled task block
  actionEngine.execute({
    actionName: 'event.create',
    actor,
    payload: {
      projectId: pNormalId,
      title: '售前周例会',
      startDate: '2026-12-21',
      startTime: '14:00',
      endTime: '15:00',
      rrule: 'FREQ=WEEKLY;BYDAY=MO',
    },
  });
  actionEngine.execute({
    actionName: 'event.create',
    actor,
    payload: {
      projectId: pIsoId,
      title: '绝密底价评审',
      startDate: '2026-12-28',
      startTime: '16:00',
      endTime: '17:00',
    },
  });
  actionEngine.execute({
    actionName: 'task.create',
    actor,
    payload: {
      projectId: pNormalId,
      title: '核对星号条款',
      dueDate: '2026-12-28',
      scheduledDate: '2026-12-28',
      scheduledStart: '10:00',
      scheduledEnd: '11:30',
    },
  });

  // 1. /api/calendar/range expands RRULE (2026-12-21 & 2026-12-28), includes isolated event (own UI) & scheduled task block
  const calRes = await app.request(
    'http://127.0.0.1/api/calendar/range?from=2026-12-21&to=2026-12-31',
    { headers: { authorization: `Bearer ${tok.plainToken}` } }
  );
  assert.equal(calRes.status, 200);
  const calBody = (await calRes.json()) as {
    events: Array<{ title: string; startDate: string; isRecurringInstance: boolean }>;
    taskBlocks: Array<{ title: string; startDate: string }>;
  };
  const weeklyOccs = calBody.events.filter((e) => e.title === '售前周例会');
  assert.deepEqual(
    weeklyOccs.map((e) => e.startDate),
    ['2026-12-21', '2026-12-28']
  );
  assert.equal(weeklyOccs[0]?.isRecurringInstance, true);
  assert.ok(calBody.events.some((e) => e.title === '绝密底价评审'));
  assert.equal(calBody.taskBlocks.length, 1);
  assert.equal(calBody.taskBlocks[0]?.title, '核对星号条款');

  // 2. /api/agent/events MUST expand RRULE AND exclude isolated project's event
  const agentEvRes = await app.request(
    'http://127.0.0.1/api/agent/events?from=2026-12-21&to=2026-12-31',
    { headers: { authorization: `Bearer ${tok.plainToken}` } }
  );
  assert.equal(agentEvRes.status, 200);
  const agentEvBody = (await agentEvRes.json()) as {
    events: Array<{ title: string; startDate: string }>;
    taskBlocks: Array<{ title: string }>;
  };
  assert.equal(agentEvBody.events.filter((e) => e.title === '售前周例会').length, 2);
  assert.equal(agentEvBody.events.some((e) => e.title === '绝密底价评审'), false);
  assert.equal(agentEvBody.taskBlocks.length, 1);

  // 3. POST /api/calendar/parse-nl (local mode) detects conflict with expanded RRULE event at 2026-12-28 14:00-15:00
  const nlLocalRes = await app.request('http://127.0.0.1/api/calendar/parse-nl', {
    method: 'POST',
    headers: authHeaders(tok.plainToken),
    body: JSON.stringify({
      text: '12月28日14:30-15:30跟华东医院存储扩容客户沟通 https://meeting.example/123',
      mode: 'local',
      referenceDate: '2026-12-24T09:00:00+08:00',
    }),
  });
  assert.equal(nlLocalRes.status, 200);
  const nlLocalBody = (await nlLocalRes.json()) as {
    draft: { projectId: string; meetingUrl: string; startTime: string; endTime: string };
    conflicts: Array<{ title: string }>;
  };
  assert.equal(nlLocalBody.draft.projectId, pNormalId);
  assert.equal(nlLocalBody.draft.meetingUrl, 'https://meeting.example/123');
  assert.equal(nlLocalBody.draft.startTime, '14:30');
  assert.equal(nlLocalBody.draft.endTime, '15:30');
  assert.equal(nlLocalBody.conflicts.length, 1);
  assert.equal(nlLocalBody.conflicts[0]?.title, '售前周例会');

  // 4. POST /api/calendar/parse-nl (AI mode) routes through RelayBridge with member locked to restricted
  const workerPromise = (async () => {
    const claimed = await relayBridge.take(2000);
    assert.ok(claimed);
    assert.equal(claimed.userId, member.id);
    assert.equal(claimed.capabilityMode, 'restricted');
    assert.equal(claimed.tools, 0);
    assert.equal(claimed.skipMemory, true);
    // Ensure isolated project name was NOT leaked in system prompt
    const sysText = String(claimed.messages[0]?.content ?? '');
    assert.ok(sysText.includes('华东医院存储扩容'));
    assert.ok(!sysText.includes('保密标段'));
    relayBridge.reply({
      id: claimed.id,
      session: claimed.session,
      text: JSON.stringify({
        items: [
          {
            title: 'AI 拆解：客户终审会',
            startDate: '2026-12-29',
            endDate: '2026-12-29',
            startTime: '09:30',
            endTime: '10:30',
            allDay: false,
            projectId: pNormalId,
            location: '3楼会议室',
          },
        ],
      }),
    });
  })();

  const nlAiRes = await app.request('http://127.0.0.1/api/calendar/parse-nl', {
    method: 'POST',
    headers: authHeaders(tok.plainToken),
    body: JSON.stringify({
      text: '下周二上午九点半在3楼会议室开终审会',
      mode: 'ai',
      referenceDate: '2026-12-24T09:00:00+08:00',
    }),
  });
  await workerPromise;
  assert.equal(nlAiRes.status, 200);
  const nlAiBody = (await nlAiRes.json()) as { mode: string; draft: { title: string; location: string } };
  assert.equal(nlAiBody.mode, 'ai');
  assert.equal(nlAiBody.draft.title, 'AI 拆解：客户终审会');
  assert.equal(nlAiBody.draft.location, '3楼会议室');

  // 5. Widget bootstrap works with widget:rw scoped token
  const widgetRes = await app.request('http://127.0.0.1/api/widget/bootstrap?date=2026-12-28', {
    headers: { authorization: `Bearer ${widgetTok.plainToken}` },
  });
  assert.equal(widgetRes.status, 200);
  const widgetBody = (await widgetRes.json()) as {
    ok: boolean;
    todayEvents: Array<{ title: string }>;
    todayTaskBlocks: Array<{ title: string }>;
  };
  assert.equal(widgetBody.ok, true);
  assert.ok(widgetBody.todayEvents.some((e) => e.title === '售前周例会'));
  assert.equal(widgetBody.todayTaskBlocks.length, 1);

  // 6. SSE /api/stream delivers real-time connected + mutation events strictly to authorized user
  const abortController = new AbortController();
  const sseRes = await app.request('http://127.0.0.1/api/stream', {
    headers: { authorization: `Bearer ${tok.plainToken}` },
    signal: abortController.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();

  const firstChunk = await reader.read();
  const firstText = decoder.decode(firstChunk.value);
  assert.match(firstText, /event: connected/);

  // Trigger a task creation -> SSE stream receives mutation event immediately
  const sseTaskRes = await app.request('http://127.0.0.1/api/actions/task.create', {
    method: 'POST',
    headers: authHeaders(tok.plainToken),
    body: JSON.stringify({ via: 'web', payload: { title: 'SSE 实时推送校验任务' } }),
  });
  assert.equal(sseTaskRes.status, 200);

  const secondChunk = await reader.read();
  const secondText = decoder.decode(secondChunk.value);
  assert.match(secondText, /event: mutation/);
  assert.match(secondText, /task\.create/);

  abortController.abort();
  await reader.cancel().catch(() => {});

  relayBridge.close();
  db.close();
});
