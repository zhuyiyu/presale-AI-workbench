import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { createUserApiToken, ensureInitialSuperAdmin } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

type PreviewBody = {
  ok: boolean;
  date: string;
  tomorrowDate: string;
  completedTodayCount: number;
  completedToday: Array<{ taskId: string; title: string; projectName: string }>;
  notesToday: Array<{ id: string; title?: string; category: string; content: string; projectName: string }>;
  waitingTasks: Array<{ id: string; title: string; waitingFor?: string; followUpDate?: string }>;
  tomorrowTasks: Array<{ taskId: string; id: string; title: string; dueDate: string; scheduledDate?: string; followUpDate?: string }>;
  unfinishedTasks: Array<{ id: string; title: string; status: string; waitingFor?: string; followUpDate?: string }>;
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
