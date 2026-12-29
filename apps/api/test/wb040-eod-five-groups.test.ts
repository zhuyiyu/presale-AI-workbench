import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { createUserApiToken, ensureInitialSuperAdmin } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { toBusinessYmd } from '../src/routes/shutdown.js';

type PreviewBody = {
  ok: boolean;
  date: string;
  tomorrowDate: string;
  completedTodayCount: number;
  completedToday: Array<{ taskId: string; title: string; projectName: string }>;
  notesToday: Array<{ id: string; title?: string; category: string; content: string; projectName: string }>;
  waitingTasks: Array<{ id: string; title: string; waitingFor?: string; followUpDate?: string }>;
  tomorrowTasks: Array<{ taskId: string; id: string; title: string; dueDate: string; scheduledDate?: string; followUpDate?: string }>;
  tomorrowTop3: Array<{ taskId: string; title: string }>;
  tomorrowFocusFixedIds?: string[];
  tomorrowFocusHiddenCount?: number;
  unfinishedTasks: Array<{ id: string; title: string; status: string; waitingFor?: string; followUpDate?: string; pinnedTop3Date?: string }>;
};

test('shutdown preview returns five real-data groups with consistent counts and no isolated leakage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-eod-five-groups-'));
  const db = openDatabase(join(dir, 'wb.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'eod-five-groups',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const auth = { Authorization: `Bearer ${tok.plainToken}`, 'Content-Type': 'application/json' };
    const actor: Actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active',
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    };

    const now = '2026-12-29T01:00:00.000Z';
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at)
       VALUES ('p_main_eod', ?, '主项目', 'shared', 'normal', ?, ?)`
    ).run(boot.user.id, now, now);
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at)
       VALUES ('p_iso_eod', ?, '隔离项目', 'shared', 'isolated', ?, ?)`
    ).run(boot.user.id, now, now);

    const created = (payload: Record<string, unknown>) =>
      actionEngine.execute({ actionName: 'task.create', actor, via: 'web', payload }).data.task as {
        id: string;
        version: number;
      };

    const doneToday = created({ projectId: 'p_main_eod', title: '完成今日验收', dueDate: '2026-12-29' });
    actionEngine.execute({
      actionName: 'task.update',
      actor,
      via: 'web',
      payload: { id: doneToday.id, status: 'done', completedAt: '2026-12-29T09:00:00+08:00' },
    });

    const dueToday = created({ projectId: 'p_main_eod', title: '今日到期未完成', dueDate: '2026-12-29' });
    const waiting = created({
      projectId: 'p_main_eod',
      title: '等客户确认方案',
      dueDate: '2027-01-10',
      followUpDate: '2026-12-29',
    });
    actionEngine.execute({
      actionName: 'task.to_waiting',
      actor,
      via: 'web',
      baseVersion: waiting.version,
      payload: { id: waiting.id, waitingFor: '客户张工', followUpDate: '2026-12-29' },
    });
    const followUpToday = created({
      projectId: 'p_main_eod',
      title: '今日到期跟进事项',
      dueDate: '2027-01-12',
      followUpDate: '2026-12-29',
    });
    created({ projectId: 'p_main_eod', title: '明日到期事项', dueDate: '2026-12-30' });
    created({
      projectId: 'p_main_eod',
      title: '明日已排期事项',
      dueDate: '2027-01-05',
      scheduledDate: '2026-12-30',
      scheduledStart: '09:00',
      scheduledEnd: '10:00',
    });
    created({
      projectId: 'p_main_eod',
      title: '明日等待跟进',
      dueDate: '2027-01-06',
      followUpDate: '2026-12-30',
      status: 'waiting',
      waitingFor: '供应商李工',
    });
    const isolatedTask = created({ projectId: 'p_iso_eod', title: 'SECRET_ISO_EOD_TASK', dueDate: '2026-12-29' });

    db.prepare(
      `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
       VALUES ('note-main-today', ?, 'p_main_eod', '进展', '今日随手记：确认明日评审', 0, 1, ?, ?)`
    ).run(boot.user.id, '2026-12-29T08:00:00+08:00', '2026-12-29T08:00:00+08:00');
    db.prepare(
      `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
       VALUES ('note-iso-today', ?, 'p_iso_eod', '进展', 'SECRET_ISO_EOD_NOTE', 0, 1, ?, ?)`
    ).run(boot.user.id, '2026-12-29T08:10:00+08:00', '2026-12-29T08:10:00+08:00');

    const previewRes = await app.fetch(
      new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29&mode=rule', { headers: auth })
    );
    assert.equal(previewRes.status, 200);
    const previewText = await previewRes.text();
    assert.ok(!previewText.includes('SECRET_ISO_EOD_TASK'));
    assert.ok(!previewText.includes('SECRET_ISO_EOD_NOTE'));
    const body = JSON.parse(previewText) as PreviewBody;

    assert.equal(body.completedTodayCount, body.completedToday.length);
    assert.equal(body.completedToday.length, 1);
    assert.equal(body.completedToday[0]!.title, '完成今日验收');
    assert.equal(body.completedToday[0]!.projectName, '主项目');

    assert.equal(body.notesToday.length, 1);
    assert.ok(body.notesToday.some((n) => n.content.includes('确认明日评审') && n.projectName === '主项目'));

    const waitingRow = body.waitingTasks.find((t) => t.id === waiting.id);
    assert.ok(waitingRow);
    assert.equal(waitingRow.waitingFor, '客户张工');
    assert.equal(waitingRow.followUpDate, '2026-12-29');
    assert.ok(body.waitingTasks.some((t) => t.id === followUpToday.id));
    assert.ok(!body.waitingTasks.some((t) => t.id === dueToday.id));

    assert.ok(body.unfinishedTasks.some((t) => t.id === dueToday.id));
    assert.ok(!body.unfinishedTasks.some((t) => t.id === isolatedTask.id));

    const tomorrowTitles = body.tomorrowTasks.map((t) => t.title);
    assert.ok(tomorrowTitles.includes('明日到期事项'));
    assert.ok(tomorrowTitles.includes('明日已排期事项'));
    assert.ok(tomorrowTitles.includes('明日等待跟进'));
    assert.ok(!body.tomorrowTasks.some((t) => t.id === isolatedTask.id));

    // Committing defer_tomorrow must make the live tomorrow count consistent with the reloaded actual list.
    const commitRes = await app.fetch(
      new Request('http://127.0.0.1/api/actions/shutdown.commit', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          via: 'web',
          payload: {
            date: '2026-12-29',
            tomorrowDate: '2026-12-30',
            decisions: [{ taskId: dueToday.id, action: 'defer_tomorrow' }],
          },
        }),
      })
    );
    const commitText = await commitRes.text();
    assert.equal(commitRes.status, 200, commitText);
    const commit = JSON.parse(commitText) as { batchId?: string };
    assert.ok(commit.batchId);

    const afterCommit = (await (
      await app.fetch(new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29&mode=rule', { headers: auth }))
    ).json()) as PreviewBody;
    assert.ok(afterCommit.tomorrowTasks.some((t) => t.id === dueToday.id && t.dueDate === '2026-12-30'));
    assert.ok(!afterCommit.waitingTasks.some((t) => t.id === dueToday.id));

    const undoRes = await app.fetch(
      new Request('http://127.0.0.1/api/actions/inbox.undo', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ via: 'web', payload: { batchId: commit.batchId } }),
      })
    );
    const undoText = await undoRes.text();
    assert.equal(undoRes.status, 200, undoText);
    const afterUndo = (await (
      await app.fetch(new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29&mode=rule', { headers: auth }))
    ).json()) as PreviewBody;
    assert.ok(!afterUndo.tomorrowTasks.some((t) => t.id === dueToday.id));
    assert.ok(afterUndo.unfinishedTasks.some((t) => t.id === dueToday.id));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shutdown preview attributes UTC+8 boundary timestamps and date strings to a single business day without cross-day duplication', async () => {
  assert.equal(toBusinessYmd('2026-12-28T15:30:00.000Z'), '2026-12-28');
  assert.equal(toBusinessYmd('2026-12-28T16:30:00.000Z'), '2026-12-29');
  assert.equal(toBusinessYmd('2026-12-29T16:30:00.000Z'), '2026-12-30');
  assert.equal(toBusinessYmd('2026-12-29T23:45:00+08:00'), '2026-12-29');
  assert.equal(toBusinessYmd('2026-12-29'), '2026-12-29');
  assert.equal(toBusinessYmd('2026-12-29 09:00:00'), '2026-12-29');

  const dir = mkdtempSync(join(tmpdir(), 'wb-eod-tz-'));
  const db = openDatabase(join(dir, 'wb.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'eod-tz',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const auth = {
      Authorization: `Bearer ${tok.plainToken}`,
      'Content-Type': 'application/json',
    };
    const actor: Actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active',
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    };

    const createDone = (title: string, completedAt: string) => {
      const created = actionEngine.execute({
        actionName: 'task.create',
        actor,
        via: 'web',
        payload: { title, priority: '中' },
      }).data.task as { id: string; version: number };
      actionEngine.execute({
        actionName: 'task.update',
        actor,
        via: 'web',
        baseVersion: created.version,
        payload: { id: created.id, status: 'done', completedAt },
      });
      return created.id;
    };

    const donePrevLate = createDone('前日23:30完成', '2026-12-28T15:30:00.000Z');
    const doneCurrEarly = createDone('当日00:30完成', '2026-12-28T16:30:00.000Z');
    const doneCurrDateOnly = createDone('当日纯日期完成', '2026-12-29');
    const doneCurrLateOffset = createDone('当日23:45完成', '2026-12-29T23:45:00+08:00');
    const doneNextEarly = createDone('次日00:30完成', '2026-12-29T16:30:00.000Z');

    const insertNote = (id: string, content: string, createdAt: string) => {
      db.prepare(
        `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
         VALUES (?, ?, NULL, '进展', ?, 0, 1, ?, ?)`
      ).run(id, boot.user.id, content, createdAt, createdAt);
    };
    insertNote('n-prev-late', '前日23:30随手记', '2026-12-28T15:30:00.000Z');
    insertNote('n-curr-early', '当日00:30随手记', '2026-12-28T16:30:00.000Z');
    insertNote('n-curr-date', '当日纯日期随手记', '2026-12-29');
    insertNote('n-next-early', '次日00:30随手记', '2026-12-29T16:30:00.000Z');

    const fetchDay = async (ymd: string) =>
      (await (
        await app.fetch(new Request(`http://127.0.0.1/api/shutdown/preview?date=${ymd}&mode=rule`, { headers: auth }))
      ).json()) as PreviewBody;

    const day28 = await fetchDay('2026-12-28');
    const day29 = await fetchDay('2026-12-29');
    const day30 = await fetchDay('2026-12-30');

    assert.deepEqual(
      day28.completedToday.map((t) => t.taskId),
      [donePrevLate],
      '2026-12-28 must only include 23:30 UTC+8 task, never 00:30 next day'
    );
    assert.deepEqual(
      new Set(day29.completedToday.map((t) => t.taskId)),
      new Set([doneCurrEarly, doneCurrDateOnly, doneCurrLateOffset]),
      '2026-12-29 must include UTC+8 00:30..23:45 and bare date string only'
    );
    assert.deepEqual(
      day30.completedToday.map((t) => t.taskId),
      [doneNextEarly],
      '2026-12-30 must only include 00:30 UTC+8 next-day task'
    );

    assert.deepEqual(day28.notesToday.map((n) => n.id), ['n-prev-late']);
    assert.deepEqual(new Set(day29.notesToday.map((n) => n.id)), new Set(['n-curr-early', 'n-curr-date']));
    assert.deepEqual(day30.notesToday.map((n) => n.id), ['n-next-early']);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shutdown preview excludes future-due scheduled-today tasks, avoids silent truncation, preserves AI input cap and project isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-eod-bounds-'));
  const db = openDatabase(join(dir, 'wb.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    let capturedTaskCount = -1;
    let capturedPrompt = '';
    const fakeRelayBridge = {
      isOnline: () => true,
      isOnlineFor: () => true,
      getCatalog: () => [{ id: 'mock-model', name: 'Mock' }],
      ask: async (opts: { messages: Array<{ role: string; content: string }> }) => {
        const userMsg = opts.messages.find((m) => m.role === 'user')?.content ?? '';
        capturedPrompt = userMsg;
        const parsed = JSON.parse(userMsg) as { tasks: Array<{ taskId: string }> };
        capturedTaskCount = parsed.tasks.length;
        return JSON.stringify({
          tasks: parsed.tasks.map((t) => ({ taskId: t.taskId, action: 'defer_tomorrow', reason: '顺延处理' })),
          tomorrowTop3Ids: [],
        });
      },
    };
    const { app, actionEngine } = createApiApp({ db, relayBridge: fakeRelayBridge as never });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'eod-bounds',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const auth = {
      Authorization: `Bearer ${tok.plainToken}`,
      'Content-Type': 'application/json',
    };
    const actor: Actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active',
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    };
    const now = '2026-12-29T02:00:00.000Z';
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at)
       VALUES ('p_iso_bounds', ?, '隔离边界项目', 'shared', 'isolated', ?, ?)`
    ).run(boot.user.id, now, now);

    // Future-due task scheduled today must NOT be classified as due/overdue unfinished
    const futureScheduled = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        title: '未来到期今日排期项',
        priority: '高',
        dueDate: '2027-01-05',
        scheduledDate: '2026-12-29',
      },
    }).data.task as { id: string };

    for (let i = 1; i <= 25; i += 1) {
      actionEngine.execute({
        actionName: 'task.create',
        actor,
        via: 'web',
        payload: { title: `到期任务${i}`, priority: '中', dueDate: '2026-12-29' },
      });
    }
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: { projectId: 'p_iso_bounds', title: 'SECRET_ISO_BOUND_TASK', dueDate: '2026-12-29' },
    });

    // 1 visible fixed tomorrow focus + 1 isolated fixed tomorrow focus -> 1 slot left
    const visibleFixed = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: { title: '明日可见固定重点', priority: '高', dueDate: '2026-12-30', pinnedTop3Date: '2026-12-30' },
    }).data.task as { id: string };
    const isoFixed = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: { projectId: 'p_iso_bounds', title: 'SECRET_ISO_FIXED', dueDate: '2026-12-30', pinnedTop3Date: '2026-12-30' },
    }).data.task as { id: string };

    for (let i = 1; i <= 35; i += 1) {
      db.prepare(
        `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
         VALUES (?, ?, NULL, '进展', ?, 0, 1, ?, ?)`
      ).run(`note-bulk-${i}`, boot.user.id, `今日批量随手记 ${i}`, '2026-12-29T09:00:00+08:00', '2026-12-29T09:00:00+08:00');
    }
    db.prepare(
      `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
       VALUES ('note-iso-bound', ?, 'p_iso_bounds', '进展', 'SECRET_ISO_BOUND_NOTE', 0, 1, ?, ?)`
    ).run(boot.user.id, '2026-12-29T09:00:00+08:00', '2026-12-29T09:00:00+08:00');

    const res = await app.fetch(new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29', { headers: auth }));
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('SECRET_ISO_BOUND_TASK'));
    assert.ok(!text.includes('SECRET_ISO_FIXED'));
    assert.ok(!text.includes('SECRET_ISO_BOUND_NOTE'));
    assert.ok(!text.includes(isoFixed.id));
    const body = JSON.parse(text) as PreviewBody;

    assert.ok(!body.unfinishedTasks.some((t) => t.id === futureScheduled.id), 'future-due scheduled-today task must not enter due/overdue list');
    assert.equal(body.unfinishedTasks.length, 25, 'must not silently truncate unfinishedTasks at 20');
    assert.equal(body.notesToday.length, 35, 'must not silently truncate notesToday at 30');
    assert.equal(capturedTaskCount, 20, 'assistant input must stay capped at 20 tasks');
    assert.ok(!capturedPrompt.includes('SECRET_ISO'), 'assistant input must preserve project isolation');
    assert.deepEqual(body.tomorrowFocusFixedIds, [visibleFixed.id]);
    assert.equal(body.tomorrowFocusHiddenCount, 1);
    assert.ok(body.tomorrowTop3.length <= 1, 'remaining focus slots must account for both visible and hidden fixed focus tasks');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e1359: task-field, focus-setting, and dual sources follow defer/keep/waiting/drop/complete rules with reopen parity and atomic undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-e1359-sources-'));
  const db = openDatabase(join(dir, 'test.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'e1359-sources',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const auth = { Authorization: `Bearer ${tok.plainToken}` };
    const actor: Actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active',
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    };
    const createTask = (payload: Record<string, unknown>) =>
      actionEngine.execute({ actionName: 'task.create', actor, via: 'web', payload }).data.task as {
        id: string;
        version: number;
      };
    const readTask = (id: string) =>
      db
        .prepare('SELECT id, status, due_date, scheduled_date, waiting_for, pinned_top3_date FROM tasks WHERE id = ?')
        .get(id) as Record<string, unknown>;
    const readFocusItems = (day: string): string[] => {
      const row = db
        .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'focus'")
        .get(boot.user.id) as { value_json: string } | undefined;
      if (!row) return [];
      const parsed = JSON.parse(row.value_json) as Record<string, { items?: Array<{ taskId?: string } | string> }>;
      const items = parsed[day]?.items ?? [];
      return items.map((x) => (typeof x === 'string' ? x : x.taskId ?? ''));
    };
    const getPreview = async () => {
      const res = await app.fetch(
        new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29&mode=rule', { headers: auth })
      );
      assert.equal(res.status, 200);
      return (await res.json()) as PreviewBody;
    };

    // 1. Task-field only source: defer keeps tomorrow focus; drop removes tomorrow focus & keeps task
    const fieldDefer = createTask({ title: '字段来源顺延', dueDate: '2026-12-29', pinnedTop3Date: '2026-12-30' });
    const fieldDrop = createTask({ title: '字段来源放弃', dueDate: '2026-12-29', scheduledDate: '2026-12-29', pinnedTop3Date: '2026-12-30' });
    const fieldCommit = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-29',
        tomorrowDate: '2026-12-30',
        decisions: [
          { taskId: fieldDefer.id, action: 'defer_tomorrow' },
          { taskId: fieldDrop.id, action: 'drop' },
        ],
      },
    });
    assert.equal(readTask(fieldDefer.id).due_date, '2026-12-30');
    assert.equal(readTask(fieldDefer.id).pinned_top3_date, '2026-12-30');
    assert.equal(readTask(fieldDrop.id).status, 'todo');
    assert.equal(readTask(fieldDrop.id).pinned_top3_date, '');
    assert.equal(readTask(fieldDrop.id).scheduled_date, '');
    const previewAfterField = await getPreview();
    assert.ok(previewAfterField.tomorrowFocusFixedIds?.includes(fieldDefer.id));
    assert.ok(!previewAfterField.tomorrowFocusFixedIds?.includes(fieldDrop.id));
    actionEngine.execute({ actionName: 'inbox.undo', actor, via: 'web', payload: { batchId: fieldCommit.batchId } });
    assert.equal(readTask(fieldDefer.id).due_date, '2026-12-29');
    assert.equal(readTask(fieldDefer.id).pinned_top3_date, '2026-12-30');
    assert.equal(readTask(fieldDrop.id).pinned_top3_date, '2026-12-30');
    // Clean pins before next scenario
    actionEngine.execute({ actionName: 'task.update', actor, via: 'web', payload: { id: fieldDefer.id, pinnedTop3Date: '' } });
    actionEngine.execute({ actionName: 'task.update', actor, via: 'web', payload: { id: fieldDrop.id, pinnedTop3Date: '' } });

    // 2. Settings-only source: keep_today keeps focus, complete & to_waiting release focus, undo restores exact setting
    const settingKeep = createTask({ title: '设置来源保持今日', dueDate: '2026-12-29' });
    const settingWait = createTask({ title: '设置来源转等待', dueDate: '2026-12-29' });
    const settingDone = createTask({ title: '设置来源完成', dueDate: '2026-12-29' });
    const initialFocusJson = JSON.stringify({
      '2026-12-29': { items: [{ taskId: fieldDefer.id, locked: false }] },
      '2026-12-30': {
        items: [
          { taskId: settingKeep.id, locked: false },
          { taskId: settingWait.id, locked: false },
          { taskId: settingDone.id, locked: false },
        ],
      },
    });
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'focus', ?, '2026-12-29T08:00:00.000Z')
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(boot.user.id, initialFocusJson);

    const previewBeforeSetting = await getPreview();
    assert.equal(
      previewBeforeSetting.unfinishedTasks.find((t) => t.id === settingKeep.id)?.pinnedTop3Date,
      '2026-12-30',
      'settings-only fixed task must expose tomorrow pinnedTop3Date in preview unfinishedTasks'
    );

    const settingCommit = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-29',
        tomorrowDate: '2026-12-30',
        decisions: [
          { taskId: settingKeep.id, action: 'keep_today' },
          { taskId: settingWait.id, action: 'to_waiting', waitingFor: '客户确认' },
          { taskId: settingDone.id, action: 'complete' },
        ],
      },
    });
    assert.deepEqual(readFocusItems('2026-12-30'), [settingKeep.id]);
    assert.deepEqual(readFocusItems('2026-12-29'), [fieldDefer.id], 'non-target day focus must stay untouched');
    assert.equal(readTask(settingWait.id).status, 'waiting');
    assert.equal(readTask(settingDone.id).status, 'done');
    const previewAfterSetting = await getPreview();
    assert.deepEqual(previewAfterSetting.tomorrowFocusFixedIds, [settingKeep.id]);
    actionEngine.execute({ actionName: 'inbox.undo', actor, via: 'web', payload: { batchId: settingCommit.batchId } });
    assert.deepEqual(readFocusItems('2026-12-30'), [settingKeep.id, settingWait.id, settingDone.id]);
    assert.equal(readTask(settingWait.id).status, 'todo');
    assert.equal(readTask(settingDone.id).status, 'todo');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e1359: real aiDirect pin to tomorrow supports defer, to_waiting, drop, and atomic undo across task + focus setting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-e1359-aidirect-'));
  const db = openDatabase(join(dir, 'test.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'e1359-aidirect',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const auth = { Authorization: `Bearer ${tok.plainToken}` };
    const actor: Actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active',
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    };
    const createTask = (title: string) =>
      actionEngine.execute({
        actionName: 'task.create',
        actor,
        via: 'web',
        payload: { title, dueDate: '2026-12-29', scheduledDate: '2026-12-29' },
      }).data.task as { id: string };
    const readTask = (id: string) =>
      db
        .prepare('SELECT id, status, due_date, scheduled_date, waiting_for, pinned_top3_date FROM tasks WHERE id = ?')
        .get(id) as Record<string, unknown>;
    const readFocusItems = (day: string): string[] => {
      const row = db
        .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'focus'")
        .get(boot.user.id) as { value_json: string } | undefined;
      if (!row) return [];
      const parsed = JSON.parse(row.value_json) as Record<string, { items?: Array<{ taskId?: string } | string> }>;
      const items = parsed[day]?.items ?? [];
      return items.map((x) => (typeof x === 'string' ? x : x.taskId ?? ''));
    };
    const getPreview = async () => {
      const res = await app.fetch(
        new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29&mode=rule', { headers: auth })
      );
      assert.equal(res.status, 200);
      return (await res.json()) as PreviewBody;
    };

    const tDefer = createTask('aiDirect固定-顺延');
    const tWait = createTask('aiDirect固定-等待');
    const tDrop = createTask('aiDirect固定-放弃');

    // Real aiDirect pin writes BOTH tasks.pinned_top3_date AND user_settings.focus[2026-12-30]
    for (const task of [tDefer, tWait, tDrop]) {
      actionEngine.execute({
        actionName: 'task.set_top3',
        actor,
        via: 'ai_confirm',
        aiDirect: true,
        payload: { id: task.id, pinned: true, date: '2026-12-30' },
      });
    }
    assert.deepEqual(readFocusItems('2026-12-30'), [tDefer.id, tWait.id, tDrop.id]);

    // 1. Defer keeps tomorrow focus in both task field and focus setting
    const deferRes = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-29',
        tomorrowDate: '2026-12-30',
        decisions: [{ taskId: tDefer.id, action: 'defer_tomorrow' }],
      },
    });
    assert.equal(readTask(tDefer.id).due_date, '2026-12-30');
    assert.equal(readTask(tDefer.id).pinned_top3_date, '2026-12-30');
    assert.deepEqual(readFocusItems('2026-12-30'), [tDefer.id, tWait.id, tDrop.id]);
    actionEngine.execute({ actionName: 'inbox.undo', actor, via: 'web', payload: { batchId: deferRes.batchId } });
    assert.equal(readTask(tDefer.id).due_date, '2026-12-29');
    assert.equal(readTask(tDefer.id).pinned_top3_date, '2026-12-30');
    assert.deepEqual(readFocusItems('2026-12-30'), [tDefer.id, tWait.id, tDrop.id]);

    // 2. to_waiting releases tomorrow focus from both task field & focus setting, keeps task, undo restores both
    const waitRes = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-29',
        tomorrowDate: '2026-12-30',
        decisions: [{ taskId: tWait.id, action: 'to_waiting', waitingFor: '法务审批' }],
      },
    });
    assert.equal(readTask(tWait.id).status, 'waiting');
    assert.equal(readTask(tWait.id).pinned_top3_date, '');
    assert.deepEqual(readFocusItems('2026-12-30'), [tDefer.id, tDrop.id]);
    assert.ok(!(await getPreview()).tomorrowFocusFixedIds?.includes(tWait.id));
    actionEngine.execute({ actionName: 'inbox.undo', actor, via: 'web', payload: { batchId: waitRes.batchId } });
    assert.equal(readTask(tWait.id).status, 'todo');
    assert.equal(readTask(tWait.id).pinned_top3_date, '2026-12-30');
    assert.deepEqual(readFocusItems('2026-12-30'), [tDefer.id, tWait.id, tDrop.id]);

    // 3. drop releases tomorrow focus from both task field & focus setting, keeps task, reopen does not resurrect fixed focus, undo restores both
    const dropRes = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-29',
        tomorrowDate: '2026-12-30',
        decisions: [{ taskId: tDrop.id, action: 'drop' }],
      },
    });
    assert.equal(readTask(tDrop.id).status, 'todo');
    assert.equal(readTask(tDrop.id).scheduled_date, '');
    assert.equal(readTask(tDrop.id).pinned_top3_date, '');
    assert.deepEqual(readFocusItems('2026-12-30'), [tDefer.id, tWait.id]);
    const previewAfterDrop = await getPreview();
    assert.ok(!previewAfterDrop.tomorrowFocusFixedIds?.includes(tDrop.id));
    assert.ok(!previewAfterDrop.tomorrowTasks.some((t) => t.id === tDrop.id));
    actionEngine.execute({ actionName: 'inbox.undo', actor, via: 'web', payload: { batchId: dropRes.batchId } });
    assert.equal(readTask(tDrop.id).scheduled_date, '2026-12-29');
    assert.equal(readTask(tDrop.id).pinned_top3_date, '2026-12-30');
    assert.deepEqual(readFocusItems('2026-12-30'), [tDefer.id, tWait.id, tDrop.id]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e1359: full-quota swap preserves order and isolated placeholder, supports atomic undo, and rolls back completely on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb040-e1359-swap-rollback-'));
  const db = openDatabase(join(dir, 'test.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'e1359-swap',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const auth = { Authorization: `Bearer ${tok.plainToken}` };
    const actor: Actor = {
      userId: boot.user.id,
      username: boot.user.username,
      displayName: boot.user.displayName,
      role: boot.user.role,
      status: 'active',
      moduleFlags: boot.user.moduleFlags,
      aiPolicy: { ...boot.user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    };
    const now = '2026-12-29T01:00:00.000Z';
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at)
       VALUES ('p_main_swap', ?, '主项目', 'shared', 'normal', ?, ?)`
    ).run(boot.user.id, now, now);
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at)
       VALUES ('p_iso_swap', ?, '隔离项目', 'shared', 'isolated', ?, ?)`
    ).run(boot.user.id, now, now);

    const createTask = (payload: Record<string, unknown>) =>
      actionEngine.execute({ actionName: 'task.create', actor, via: 'web', payload }).data.task as { id: string };
    const readTask = (id: string) =>
      db
        .prepare('SELECT id, status, due_date, scheduled_date, pinned_top3_date FROM tasks WHERE id = ?')
        .get(id) as Record<string, unknown>;
    const readFocusItems = (day: string): string[] => {
      const row = db
        .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'focus'")
        .get(boot.user.id) as { value_json: string } | undefined;
      if (!row) return [];
      const parsed = JSON.parse(row.value_json) as Record<string, { items?: Array<{ taskId?: string } | string> }>;
      const items = parsed[day]?.items ?? [];
      return items.map((x) => (typeof x === 'string' ? x : x.taskId ?? ''));
    };

    const isoFixed = createTask({ projectId: 'p_iso_swap', title: 'SECRET_ISO_SLOT', dueDate: '2026-12-30' });
    const normalA = createTask({ projectId: 'p_main_swap', title: '普通固定A', dueDate: '2026-12-29', scheduledDate: '2026-12-29' });
    const normalB = createTask({ projectId: 'p_main_swap', title: '普通固定B', dueDate: '2026-12-30' });
    const candidateC = createTask({ projectId: 'p_main_swap', title: '新候选C', dueDate: '2026-12-30' });
    const candidateD = createTask({ projectId: 'p_main_swap', title: '新候选D', dueDate: '2026-12-30' });

    // User manually pins isolated task at index 0, then aiDirect pins normalA and normalB in order [isoFixed, normalA, normalB]
    actionEngine.execute({
      actionName: 'task.set_top3',
      actor,
      via: 'web',
      payload: { id: isoFixed.id, pinned: true, date: '2026-12-30' },
    });
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'focus', ?, '2026-12-29T08:00:00.000Z')
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(boot.user.id, JSON.stringify({ '2026-12-30': { items: [{ taskId: isoFixed.id, locked: false }] } }));
    for (const task of [normalA, normalB]) {
      actionEngine.execute({
        actionName: 'task.set_top3',
        actor,
        via: 'ai_confirm',
        aiDirect: true,
        payload: { id: task.id, pinned: true, date: '2026-12-30' },
      });
    }
    assert.deepEqual(readFocusItems('2026-12-30'), [isoFixed.id, normalA.id, normalB.id]);

    // 1. Failure rollback: defer_tomorrow keeps focus (still 3/3) + adding candidateC -> 409 and zero mutations
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'shutdown.commit',
          actor,
          via: 'web',
          payload: {
            date: '2026-12-29',
            tomorrowDate: '2026-12-30',
            decisions: [{ taskId: normalA.id, action: 'defer_tomorrow' }],
            tomorrowTop3Ids: [candidateC.id],
          },
        }),
      /最多三项/
    );
    assert.equal(readTask(normalA.id).due_date, '2026-12-29');
    assert.equal(readTask(normalA.id).pinned_top3_date, '2026-12-30');
    assert.equal(readTask(candidateC.id).pinned_top3_date, '');
    assert.deepEqual(readFocusItems('2026-12-30'), [isoFixed.id, normalA.id, normalB.id]);

    // 2. Failure rollback: drop frees 1 slot (2/3) + adding 2 candidates -> 409 and full rollback (normalA & focus untouched)
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'shutdown.commit',
          actor,
          via: 'web',
          payload: {
            date: '2026-12-29',
            tomorrowDate: '2026-12-30',
            decisions: [{ taskId: normalA.id, action: 'drop' }],
            tomorrowTop3Ids: [candidateC.id, candidateD.id],
          },
        }),
      /最多三项/
    );
    assert.equal(readTask(normalA.id).pinned_top3_date, '2026-12-30');
    assert.equal(readTask(normalA.id).scheduled_date, '2026-12-29');
    assert.equal(readTask(candidateC.id).pinned_top3_date, '');
    assert.deepEqual(readFocusItems('2026-12-30'), [isoFixed.id, normalA.id, normalB.id]);

    // 3. Full-quota swap: drop normalA (frees 1 slot) + add candidateC -> succeeds, preserves order & isolated slot
    const swapRes = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-29',
        tomorrowDate: '2026-12-30',
        decisions: [{ taskId: normalA.id, action: 'drop' }],
        tomorrowTop3Ids: [candidateC.id],
      },
    });
    assert.ok(swapRes.batchId);
    assert.equal(readTask(normalA.id).status, 'todo');
    assert.equal(readTask(normalA.id).pinned_top3_date, '');
    assert.equal(readTask(candidateC.id).pinned_top3_date, '2026-12-30');
    assert.deepEqual(readFocusItems('2026-12-30'), [isoFixed.id, normalB.id, candidateC.id]);

    // Reopen preview reflects exact swapped state without leaking isolated task
    const reopenRes = await app.fetch(
      new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29&mode=rule', { headers: auth })
    );
    const reopenText = await reopenRes.text();
    assert.ok(!reopenText.includes('SECRET_ISO_SLOT'));
    const reopenBody = JSON.parse(reopenText) as PreviewBody;
    assert.equal(reopenBody.tomorrowFocusHiddenCount, 1);
    assert.deepEqual(new Set(reopenBody.tomorrowFocusFixedIds), new Set([normalB.id, candidateC.id]));
    assert.ok(!reopenBody.tomorrowFocusFixedIds?.includes(normalA.id));

    // Atomic undo restores both tasks and exact original focus order [isoFixed, normalA, normalB]
    actionEngine.execute({ actionName: 'inbox.undo', actor, via: 'web', payload: { batchId: swapRes.batchId } });
    assert.equal(readTask(normalA.id).pinned_top3_date, '2026-12-30');
    assert.equal(readTask(normalA.id).scheduled_date, '2026-12-29');
    assert.equal(readTask(candidateC.id).pinned_top3_date, '');
    assert.deepEqual(readFocusItems('2026-12-30'), [isoFixed.id, normalA.id, normalB.id]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
