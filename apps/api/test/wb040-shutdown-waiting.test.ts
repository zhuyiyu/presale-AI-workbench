import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { createUser, createUserApiToken, ensureInitialSuperAdmin } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { DomainError } from '../src/db/repositories.js';

test('EOD turn-to-waiting: task.to_waiting and shutdown.commit to_waiting write waiting_for/follow_up_date and undo cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-eod-wait-'));
  const db = openDatabase(join(dir, 'wb.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'eod-wait-test',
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

    const created = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        title: '确认客户接口方案',
        priority: '高',
        dueDate: '2026-12-29',
        pinnedTop3Date: '2026-12-29',
      },
    }).data.task as { id: string; version: number };

    // 1. Direct task.to_waiting (used by inline 确认转等待) writes waiting_for & follow_up_date, and inbox.undo restores
    const waitRes = actionEngine.execute({
      actionName: 'task.to_waiting',
      actor,
      via: 'web',
      baseVersion: created.version,
      payload: {
        id: created.id,
        waitingFor: '客户张工',
        followUpDate: '2026-12-31',
      },
    });
    assert.ok(waitRes.batchId, 'task.to_waiting must produce an undoable batchId');
    const afterWait = db
      .prepare('SELECT status, waiting_for, follow_up_date FROM tasks WHERE id = ?')
      .get(created.id) as { status: string; waiting_for: string; follow_up_date: string };
    assert.equal(afterWait.status, 'waiting');
    assert.equal(afterWait.waiting_for, '客户张工');
    assert.equal(afterWait.follow_up_date, '2026-12-31');

    actionEngine.execute({
      actionName: 'inbox.undo',
      actor,
      via: 'web',
      payload: { batchId: waitRes.batchId },
    });
    const afterUndo = db
      .prepare('SELECT status, waiting_for, follow_up_date FROM tasks WHERE id = ?')
      .get(created.id) as { status: string; waiting_for: string; follow_up_date: string };
    assert.equal(afterUndo.status, 'todo');
    assert.equal(afterUndo.waiting_for, '');
    assert.equal(afterUndo.follow_up_date, '');

    // 2. shutdown.commit to_waiting disposition also writes waiting_for & follow_up_date and undoes atomically
    const commitRes = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-29',
        tomorrowDate: '2026-12-30',
        taskDispositions: [
          {
            taskId: created.id,
            action: 'to_waiting',
            waitingFor: '厂商李工',
            followUpDate: '2027-01-02',
          },
        ],
      },
    });
    assert.ok(commitRes.batchId);
    const afterCommit = db
      .prepare('SELECT status, waiting_for, follow_up_date, pinned_top3_date FROM tasks WHERE id = ?')
      .get(created.id) as {
      status: string;
      waiting_for: string;
      follow_up_date: string;
      pinned_top3_date: string;
    };
    assert.equal(afterCommit.status, 'waiting');
    assert.equal(afterCommit.waiting_for, '厂商李工');
    assert.equal(afterCommit.follow_up_date, '2027-01-02');
    assert.equal(afterCommit.pinned_top3_date, '');

    // Preview route exposes waitingFor and followUpDate
    const previewRes = await app.fetch(
      new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-29', { headers: auth })
    );
    assert.equal(previewRes.status, 200);
    const preview = (await previewRes.json()) as {
      unfinishedTasks: Array<{ id: string; waitingFor?: string; followUpDate?: string }>;
    };
    const row = preview.unfinishedTasks.find((x) => x.id === created.id);
    assert.ok(row);
    assert.equal(row.waitingFor, '厂商李工');
    assert.equal(row.followUpDate, '2027-01-02');

    // Undo shutdown.commit restores status, waiting_for, follow_up_date, and pinned_top3_date
    actionEngine.execute({
      actionName: 'inbox.undo',
      actor,
      via: 'web',
      payload: { batchId: commitRes.batchId },
    });
    const afterCommitUndo = db
      .prepare('SELECT status, waiting_for, follow_up_date, pinned_top3_date FROM tasks WHERE id = ?')
      .get(created.id) as {
      status: string;
      waiting_for: string;
      follow_up_date: string;
      pinned_top3_date: string;
    };
    assert.equal(afterCommitUndo.status, 'todo');
    assert.equal(afterCommitUndo.waiting_for, '');
    assert.equal(afterCommitUndo.follow_up_date, '');
    assert.equal(afterCommitUndo.pinned_top3_date, '2026-12-29');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EOD turn-to-waiting: empty followUpDate clears SQLite while omitted followUpDate preserves existing date', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-eod-wait-clear-'));
  const db = openDatabase(join(dir, 'wb.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { actionEngine } = createApiApp({ db });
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

    const created = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        title: '带历史跟进日期的任务',
        priority: '高',
        dueDate: '2026-12-29',
        followUpDate: '2027-01-10',
      },
    }).data.task as { id: string; version: number };

    // 1. Omitting followUpDate preserves existing follow_up_date
    const preserveRes = actionEngine.execute({
      actionName: 'task.to_waiting',
      actor,
      via: 'web',
      baseVersion: created.version,
      payload: {
        id: created.id,
        waitingFor: '保留日期客户',
      },
    });
    const afterPreserve = db
      .prepare('SELECT status, waiting_for, follow_up_date, version FROM tasks WHERE id = ?')
      .get(created.id) as { status: string; waiting_for: string; follow_up_date: string; version: number };
    assert.equal(afterPreserve.status, 'waiting');
    assert.equal(afterPreserve.waiting_for, '保留日期客户');
    assert.equal(afterPreserve.follow_up_date, '2027-01-10');
    assert.ok(preserveRes.batchId);

    // 2. Explicit empty string clears follow_up_date in SQLite, and undo restores 2027-01-10
    const clearRes = actionEngine.execute({
      actionName: 'task.to_waiting',
      actor,
      via: 'web',
      baseVersion: afterPreserve.version,
      payload: {
        id: created.id,
        waitingFor: '清空日期客户',
        followUpDate: '',
      },
    });
    const afterClear = db
      .prepare('SELECT status, waiting_for, follow_up_date FROM tasks WHERE id = ?')
      .get(created.id) as { status: string; waiting_for: string; follow_up_date: string };
    assert.equal(afterClear.status, 'waiting');
    assert.equal(afterClear.waiting_for, '清空日期客户');
    assert.equal(afterClear.follow_up_date, '');

    actionEngine.execute({
      actionName: 'inbox.undo',
      actor,
      via: 'web',
      payload: { batchId: clearRes.batchId },
    });
    const afterUndoClear = db
      .prepare('SELECT status, waiting_for, follow_up_date, version FROM tasks WHERE id = ?')
      .get(created.id) as { status: string; waiting_for: string; follow_up_date: string; version: number };
    assert.equal(afterUndoClear.follow_up_date, '2027-01-10');

    // 3. shutdown.commit to_waiting with followUpDate: '' also clears follow_up_date and undoes cleanly
    const commitClear = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-29',
        tomorrowDate: '2026-12-30',
        taskDispositions: [
          {
            taskId: created.id,
            action: 'to_waiting',
            waitingFor: '收口清空客户',
            followUpDate: '',
            baseVersion: afterUndoClear.version,
          },
        ],
      },
    });
    const afterCommitClear = db
      .prepare('SELECT waiting_for, follow_up_date FROM tasks WHERE id = ?')
      .get(created.id) as { waiting_for: string; follow_up_date: string };
    assert.equal(afterCommitClear.waiting_for, '收口清空客户');
    assert.equal(afterCommitClear.follow_up_date, '');

    actionEngine.execute({
      actionName: 'inbox.undo',
      actor,
      via: 'web',
      payload: { batchId: commitClear.batchId },
    });
    const afterCommitClearUndo = db
      .prepare('SELECT follow_up_date FROM tasks WHERE id = ?')
      .get(created.id) as { follow_up_date: string };
    assert.equal(afterCommitClearUndo.follow_up_date, '2027-01-10');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EOD turn-to-waiting: preserves editor/viewer/non-member permissions on shared project tasks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-eod-wait-perm-'));
  const db = openDatabase(join(dir, 'wb.sqlite'), { initSchema: true });
  try {
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { actionEngine } = createApiApp({ db });
    const makeActor = (user: { id: string; username: string; displayName: string; role: Actor['role']; moduleFlags: Actor['moduleFlags']; aiPolicy: Actor['aiPolicy'] }): Actor => ({
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      status: 'active',
      moduleFlags: user.moduleFlags,
      aiPolicy: { ...user.aiPolicy, directWrite: true },
      authType: 'session',
      allowDirectWrite: true,
    });

    const ownerActor = makeActor(boot.user);
    const editorUser = createUser(db, { username: 'eod-editor', password: '{{SECRET_6k1fm0qa}}', role: 'member' });
    const viewerUser = createUser(db, { username: 'eod-viewer', password: '{{SECRET_6k1fm0qa}}', role: 'member' });
    const strangerUser = createUser(db, { username: 'eod-stranger', password: '{{SECRET_6k1fm0qa}}', role: 'member' });

    const now = '2026-12-29T01:00:00.000Z';
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_shared_eod', ?, '共享收口项目', 'shared', 'normal', ?, ?)`
    ).run(boot.user.id, now, now);
    db.prepare(
      `INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('p_shared_eod', ?, 'editor', ?)`
    ).run(editorUser.id, now);
    db.prepare(
      `INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('p_shared_eod', ?, 'viewer', ?)`
    ).run(viewerUser.id, now);

    const task = actionEngine.execute({
      actionName: 'task.create',
      actor: ownerActor,
      via: 'web',
      payload: {
        projectId: 'p_shared_eod',
        title: '共享项目等待权限验证',
        priority: '高',
        dueDate: '2026-12-29',
        followUpDate: '2027-01-10',
      },
    }).data.task as { id: string; version: number };

    // Viewer cannot turn task to waiting
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'task.to_waiting',
          actor: makeActor(viewerUser),
          via: 'web',
          baseVersion: task.version,
          payload: { id: task.id, waitingFor: '越权测试', followUpDate: '' },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );

    // Non-member cannot turn task to waiting
    assert.throws(
      () =>
        actionEngine.execute({
          actionName: 'task.to_waiting',
          actor: makeActor(strangerUser),
          via: 'web',
          baseVersion: task.version,
          payload: { id: task.id, waitingFor: '非成员测试', followUpDate: '' },
        }),
      (err: unknown) => err instanceof DomainError && err.status === 403
    );

    // Editor can turn task to waiting and clear followUpDate
    const editorRes = actionEngine.execute({
      actionName: 'task.to_waiting',
      actor: makeActor(editorUser),
      via: 'web',
      baseVersion: task.version,
      payload: { id: task.id, waitingFor: '编辑者跟进对象', followUpDate: '' },
    });
    assert.ok(editorRes.batchId);
    const row = db
      .prepare('SELECT status, waiting_for, follow_up_date FROM tasks WHERE id = ?')
      .get(task.id) as { status: string; waiting_for: string; follow_up_date: string };
    assert.equal(row.status, 'waiting');
    assert.equal(row.waiting_for, '编辑者跟进对象');
    assert.equal(row.follow_up_date, '');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
