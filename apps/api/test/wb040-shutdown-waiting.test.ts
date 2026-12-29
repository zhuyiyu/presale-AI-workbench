import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { createUserApiToken, ensureInitialSuperAdmin } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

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
