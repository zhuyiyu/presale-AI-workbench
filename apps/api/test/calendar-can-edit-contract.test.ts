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

test('canEdit contract: owner/editor get canEdit=true, viewer gets canEdit=false, external read-only keeps readOnly=true & canEdit=false', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'cal_owner',
    password: 'BossPassword!1',
    role: 'member',
  });
  const editor = createUser(db, {
    username: 'cal_editor',
    password: 'BossPassword!1',
    role: 'member',
  });
  const viewer = createUser(db, {
    username: 'cal_viewer',
    password: 'BossPassword!1',
    role: 'member',
  });

  const tokOwner = createUserApiToken(db, {
    userId: owner.id,
    name: 'owner-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const tokEditor = createUserApiToken(db, {
    userId: editor.id,
    name: 'editor-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const tokViewer = createUserApiToken(db, {
    userId: viewer.id,
    name: 'viewer-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const { app } = createApiApp({ db, edition: 'enterprise' });

  const postAction = async (
    token: string,
    name: string,
    payload: Record<string, unknown>,
    extra: Record<string, unknown> = {}
  ) => {
    const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ via: 'web', payload, ...extra }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  // Owner creates shared project and adds editor + viewer
  const pRes = await postAction(tokOwner.plainToken, 'project.create', {
    name: '共享权限测试项目',
    client: '测试客户',
    stage: '需求调研',
    visibility: 'shared',
  });
  assert.equal(pRes.status, 200);
  const projectId = ((pRes.body.data as Record<string, unknown>).project as { id: string }).id;

  const shareEditor = await postAction(tokOwner.plainToken, 'project.share_member', {
    projectId,
    userId: editor.id,
    role: 'editor',
  });
  assert.equal(shareEditor.status, 200);

  const shareViewer = await postAction(tokOwner.plainToken, 'project.share_member', {
    projectId,
    userId: viewer.id,
    role: 'viewer',
  });
  assert.equal(shareViewer.status, 200);

  // Create normal event, external read-only event, scheduled task, and unscheduled task in shared project
  const evRes = await postAction(tokOwner.plainToken, 'event.create', {
    title: '共享项目评审会',
    projectId,
    startDate: '2026-12-30',
    endDate: '2026-12-30',
    startTime: '10:00',
    endTime: '11:00',
    allDay: false,
  });
  assert.equal(evRes.status, 200);
  const eventId = ((evRes.body.data as Record<string, unknown>).event as { id: string }).id;

  const now = new Date().toISOString();
  const roEventId = 'evt_ext_ro_shared_1';
  db.prepare(
    `INSERT INTO events (
      id, owner_id, project_id, title, start_date, end_date, start_time, end_time,
      all_day, category, location, meeting_url, rrule, note, source, read_only, version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'meeting', '', '', '', '', 'ics', 1, 1, ?, ?)`
  ).run(roEventId, owner.id, projectId, '外部只读同步会', '2026-12-30', '2026-12-30', '13:00', '14:00', now, now);

  const schedTaskRes = await postAction(tokOwner.plainToken, 'task.create', {
    title: '共享已排期任务',
    projectId,
    scheduledDate: '2026-12-30',
    scheduledStart: '15:00',
    scheduledEnd: '16:00',
  });
  assert.equal(schedTaskRes.status, 200);
  const schedTaskId = ((schedTaskRes.body.data as Record<string, unknown>).task as { id: string }).id;

  const poolTaskRes = await postAction(tokOwner.plainToken, 'task.create', {
    title: '共享待排期任务',
    projectId,
  });
  assert.equal(poolTaskRes.status, 200);
  const poolTaskId = ((poolTaskRes.body.data as Record<string, unknown>).task as { id: string }).id;

  const fetchJson = async (token: string, path: string) => {
    const res = await app.request(`http://127.0.0.1${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200, `${path} failed with ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  };

  // 1) Owner checks
  const ownerCal = await fetchJson(tokOwner.plainToken, '/api/calendar/range?from=2026-12-28&to=2027-01-03');
  const ownerItems = ownerCal.items as Array<Record<string, unknown>>;
  const ownerNormalEv = ownerItems.find((i) => i.masterId === eventId);
  const ownerRoEv = ownerItems.find((i) => i.masterId === roEventId);
  const ownerTaskBlock = ownerItems.find((i) => i.masterId === schedTaskId);
  assert.equal(ownerNormalEv?.canEdit, true);
  assert.equal(ownerNormalEv?.readOnly, false);
  assert.equal(ownerRoEv?.readOnly, true);
  assert.equal(ownerRoEv?.canEdit, false);
  assert.equal(ownerTaskBlock?.canEdit, true);

  // 2) Editor checks
  const editorProj = await fetchJson(tokEditor.plainToken, '/api/projects');
  const editorProjRow = (editorProj.projects as Array<Record<string, unknown>>).find((p) => p.id === projectId);
  assert.equal(editorProjRow?.canEdit, true);

  const editorCal = await fetchJson(tokEditor.plainToken, '/api/calendar/range?from=2026-12-28&to=2027-01-03');
  const editorItems = editorCal.items as Array<Record<string, unknown>>;
  assert.equal(editorItems.find((i) => i.masterId === eventId)?.canEdit, true);
  assert.equal(editorItems.find((i) => i.masterId === roEventId)?.readOnly, true);
  assert.equal(editorItems.find((i) => i.masterId === roEventId)?.canEdit, false);
  assert.equal(editorItems.find((i) => i.masterId === schedTaskId)?.canEdit, true);

  // 3) Viewer checks across /api/projects, /api/tasks, /api/calendar/range, /api/bootstrap
  const viewerProj = await fetchJson(tokViewer.plainToken, '/api/projects');
  const viewerProjRow = (viewerProj.projects as Array<Record<string, unknown>>).find((p) => p.id === projectId);
  assert.equal(viewerProjRow?.canEdit, false);

  const viewerTasks = await fetchJson(tokViewer.plainToken, '/api/tasks');
  const viewerPoolTask = (viewerTasks.tasks as Array<Record<string, unknown>>).find((t) => t.id === poolTaskId);
  assert.equal(viewerPoolTask?.canEdit, false);

  const viewerCal = await fetchJson(tokViewer.plainToken, '/api/calendar/range?from=2026-12-28&to=2027-01-03');
  const viewerItems = viewerCal.items as Array<Record<string, unknown>>;
  const viewerNormalEv = viewerItems.find((i) => i.masterId === eventId);
  const viewerRoEv = viewerItems.find((i) => i.masterId === roEventId);
  const viewerTaskBlock = viewerItems.find((i) => i.masterId === schedTaskId);
  assert.equal(viewerNormalEv?.readOnly, false);
  assert.equal(viewerNormalEv?.canEdit, false);
  assert.equal(viewerRoEv?.readOnly, true);
  assert.equal(viewerRoEv?.canEdit, false);
  assert.equal(viewerTaskBlock?.readOnly, false);
  assert.equal(viewerTaskBlock?.canEdit, false);

  const viewerBoot = await fetchJson(
    tokViewer.plainToken,
    '/api/bootstrap?today=2026-12-30&from=2026-12-28&to=2027-01-03'
  );
  assert.equal(
    (viewerBoot.projects as Array<Record<string, unknown>>).find((p) => p.id === projectId)?.canEdit,
    false
  );
  assert.equal(
    (viewerBoot.tasks as Array<Record<string, unknown>>).find((t) => t.id === poolTaskId)?.canEdit,
    false
  );
  assert.equal(
    (viewerBoot.events as Array<Record<string, unknown>>).find((i) => i.masterId === eventId)?.canEdit,
    false
  );

  // 4) Viewer direct write API calls must still return 403 forbidden and leave DB unchanged
  const badProj = await postAction(tokViewer.plainToken, 'project.update_progress', {
    id: projectId,
    stage: '投标',
  });
  assert.equal(badProj.status, 403);
  assert.equal(badProj.body.code, 'forbidden');

  const badEv = await postAction(tokViewer.plainToken, 'event.move', {
    id: eventId,
    startDate: '2026-12-31',
    endDate: '2026-12-31',
    startTime: '14:00',
    endTime: '15:00',
  });
  assert.equal(badEv.status, 403);
  assert.equal(badEv.body.code, 'forbidden');

  const badTask = await postAction(tokViewer.plainToken, 'task.schedule_block', {
    id: schedTaskId,
    scheduledDate: '2026-12-31',
    scheduledStart: '16:00',
    scheduledEnd: '17:00',
  });
  assert.equal(badTask.status, 403);
  assert.equal(badTask.body.code, 'forbidden');

  const badToggle = await postAction(tokViewer.plainToken, 'task.toggle_done', {
    id: schedTaskId,
  });
  assert.equal(badToggle.status, 403);
  assert.equal(badToggle.body.code, 'forbidden');

  // Verify DB rows unchanged
  const projDb = db.prepare('SELECT stage, version FROM projects WHERE id = ?').get(projectId) as {
    stage: string;
    version: number;
  };
  assert.equal(projDb.stage, '需求调研');
  const evDb = db.prepare('SELECT start_date, start_time, version FROM events WHERE id = ?').get(eventId) as {
    start_date: string;
    start_time: string;
    version: number;
  };
  assert.equal(evDb.start_date, '2026-12-30');
  assert.equal(evDb.start_time, '10:00');
  const taskDb = db
    .prepare('SELECT scheduled_date, scheduled_start, status, version FROM tasks WHERE id = ?')
    .get(schedTaskId) as {
      scheduled_date: string;
      scheduled_start: string;
      status: string;
      version: number;
    };
  assert.equal(taskDb.scheduled_date, '2026-12-30');
  assert.equal(taskDb.scheduled_start, '15:00');
  assert.equal(taskDb.status, 'todo');
  assert.equal(taskDb.version, 1);
});
