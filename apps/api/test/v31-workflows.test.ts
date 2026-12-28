import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor, EffortLedger, ProjectBrief } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { createUserApiToken, ensureInitialSuperAdmin } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

test('V3.1 W3 Workflows: M3 capture->triage, M4 followup+snooze+undo, M5 shutdown batch+undo, M6 brief 0 IDs, M7 ledger & isolated privacy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v31-w3-'));
  try {
    const db = openDatabase(join(dir, 'v3.sqlite'), { initSchema: true });
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
    const tok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'w3-workflows',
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

    const pMain = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '智慧政务一期', client: '市大数据局', stage: '测试验收', dueDate: '2026-12-30' },
    }).data.project as { id: string };

    const pIso = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: {
        name: 'SECRET_ISO_V31 隐私项目',
        client: '机密客户',
        aiScopePolicy: 'isolated',
      },
    }).data.project as { id: string };

    // -----------------------------------------------------------------------
    // M3: Quick Capture -> List -> Triage -> Suggestions + Undo
    // -----------------------------------------------------------------------
    const capRes = await app.fetch(
      new Request('http://127.0.0.1/api/captures', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          content: '等张工回复智慧政务一期的厂商报价单',
          source: 'widget',
        }),
      })
    );
    assert.equal(capRes.status, 200);
    const capJson = (await capRes.json()) as { ok: boolean; batchId: string; capture: { id: string; status: string } };
    assert.equal(capJson.ok, true);
    assert.equal(capJson.capture.status, 'pending');

    const listCap = (await (
      await app.fetch(new Request('http://127.0.0.1/api/captures?status=pending', { headers: auth }))
    ).json()) as { ok: boolean; pendingCount: number; captures: Array<{ id: string }> };
    assert.equal(listCap.pendingCount, 1);
    assert.equal(listCap.captures[0]?.id, capJson.capture.id);

    const triageRes = (await (
      await app.fetch(
        new Request('http://127.0.0.1/api/captures/triage', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ captureIds: [capJson.capture.id] }),
        })
      )
    ).json()) as { ok: boolean; triagedCount: number; suggestions: Array<{ id: string; action_name: string }> };
    assert.equal(triageRes.ok, true);
    assert.equal(triageRes.triagedCount, 1);
    assert.equal(triageRes.suggestions.length, 1);
    assert.ok(!JSON.stringify(triageRes).includes('SECRET_ISO_V31'));

    // -----------------------------------------------------------------------
    // M4: Waiting Task Follow-up Radar -> Draft -> Record Follow-up + Undo
    // -----------------------------------------------------------------------
    const waitTask = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: pMain.id,
        title: '确认安全测评报告盖章',
        status: 'waiting',
        waitingFor: '安全测评报告盖章件',
        waitContact: '王经理',
        waitContactRole: 'vendor',
        followUpDate: '2026-12-25',
      },
    }).data.task as { id: string; version: number };

    const followList = (await (
      await app.fetch(new Request('http://127.0.0.1/api/followups?date=2026-12-26', { headers: auth }))
    ).json()) as { ok: boolean; overdueCount: number; items: Array<{ id: string; waitContact: string; overdueDays: number }> };
    assert.equal(followList.ok, true);
    assert.ok(followList.overdueCount >= 1);
    const matchedFollow = followList.items.find((x) => x.id === waitTask.id);
    assert.ok(matchedFollow);
    assert.equal(matchedFollow.waitContact, '王经理');
    assert.equal(matchedFollow.overdueDays, 1);

    const draftRes = (await (
      await app.fetch(
        new Request(`http://127.0.0.1/api/followups/${waitTask.id}/draft`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({}),
        })
      )
    ).json()) as { ok: boolean; draft: string; source: string };
    assert.equal(draftRes.ok, true);
    assert.ok(draftRes.draft.includes('王经理'));
    assert.ok(!/(综上所述|温馨提示|我希望这封邮件找到你)/.test(draftRes.draft));

    // Record follow-up atomically with project note, then undo
    const recRes = actionEngine.execute({
      actionName: 'task.record_followup',
      actor,
      via: 'web',
      payload: {
        id: waitTask.id,
        snoozeWorkdays: 2,
        note: '微信已提醒，对方反馈明天下班前回复',
        appendProjectNote: true,
      },
    });
    assert.ok(recRes.batchId);
    const updatedWait = recRes.data.task as { follow_up_count: number; last_followed_up_at: string; follow_up_date: string };
    assert.equal(updatedWait.follow_up_count, 1);
    assert.ok(updatedWait.last_followed_up_at.length > 0);
    assert.ok(updatedWait.follow_up_date > '2026-12-25');

    // Undo restores follow_up_count=0 and deletes the appended project note
    actionEngine.execute({
      actionName: 'inbox.undo',
      actor,
      via: 'web',
      payload: { batchId: recRes.batchId },
    });
    const afterUndoWait = db
      .prepare('SELECT follow_up_count, follow_up_date FROM tasks WHERE id = ?')
      .get(waitTask.id) as { follow_up_count: number; follow_up_date: string };
    assert.equal(afterUndoWait.follow_up_count, 0);
    assert.equal(afterUndoWait.follow_up_date, '2026-12-25');

    // -----------------------------------------------------------------------
    // M5: Daily Shutdown Preview -> Single-Batch Commit -> Full Undo
    // -----------------------------------------------------------------------
    const tTodayUnfinished = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: pMain.id,
        title: '提交阶段验收PPT',
        priority: '高',
        dueDate: '2026-12-28',
        pinnedTop3Date: '2026-12-28',
      },
    }).data.task as { id: string; due_date: string };

    const tTodayDone = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: pMain.id,
        title: '完成联调环境部署',
        priority: '高',
        estimatedMinutes: 45,
      },
    }).data.task as { id: string };
    actionEngine.execute({
      actionName: 'task.update',
      actor,
      via: 'web',
      payload: { id: tTodayDone.id, status: 'done', completedAt: '2026-12-28T10:30:00Z' },
    });

    const preview = (await (
      await app.fetch(new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-28', { headers: auth }))
    ).json()) as {
      ok: boolean;
      tomorrowDate: string;
      unfinishedTasks: Array<{ id: string; postponeImpact: { summaryZh: string } }>;
      progressDrafts: Array<{ projectId: string | null; draftContent: string }>;
      tomorrowTop3: Array<{ taskId: string }>;
    };
    assert.equal(preview.ok, true);
    assert.equal(preview.tomorrowDate, '2026-12-29');
    assert.ok(preview.unfinishedTasks.some((t) => t.id === tTodayUnfinished.id));
    assert.ok(preview.progressDrafts.some((d) => d.projectId === pMain.id));

    const commitRes = actionEngine.execute({
      actionName: 'shutdown.commit',
      actor,
      via: 'web',
      payload: {
        date: '2026-12-28',
        tomorrowDate: '2026-12-29',
        taskDispositions: [{ taskId: tTodayUnfinished.id, action: 'postpone_tomorrow' }],
        progressNotes: [{ projectId: pMain.id, content: '今日完成联调环境部署，PPT延至明日' }],
        tomorrowTop3Ids: [tTodayUnfinished.id],
        tomorrowBlocks: [
          { taskId: tTodayUnfinished.id, date: '2026-12-29', start: '09:30', end: '10:30' },
        ],
      },
    });
    assert.ok(commitRes.batchId);
    const notesBeforeUndo = (
      db.prepare('SELECT COUNT(*) AS n FROM notes WHERE project_id = ?').get(pMain.id) as { n: number }
    ).n;
    assert.equal(notesBeforeUndo, 1);

    const movedTask = db
      .prepare('SELECT due_date, pinned_top3_date, scheduled_date, scheduled_start FROM tasks WHERE id = ?')
      .get(tTodayUnfinished.id) as {
      due_date: string;
      pinned_top3_date: string;
      scheduled_date: string;
      scheduled_start: string;
    };
    assert.equal(movedTask.due_date, '2026-12-29');
    assert.equal(movedTask.pinned_top3_date, '2026-12-29');
    assert.equal(movedTask.scheduled_date, '2026-12-29');
    assert.equal(movedTask.scheduled_start, '09:30');

    // Undo the entire shutdown batch atomically!
    actionEngine.execute({
      actionName: 'inbox.undo',
      actor,
      via: 'web',
      payload: { batchId: commitRes.batchId },
    });
    const revertedTask = db
      .prepare('SELECT due_date, pinned_top3_date, scheduled_date FROM tasks WHERE id = ?')
      .get(tTodayUnfinished.id) as { due_date: string; pinned_top3_date: string; scheduled_date: string };
    assert.equal(revertedTask.due_date, '2026-12-28');
    assert.equal(revertedTask.pinned_top3_date, '2026-12-28');
    assert.equal(revertedTask.scheduled_date, '');
    const notesAfterUndo = (
      db.prepare('SELECT COUNT(*) AS n FROM notes WHERE project_id = ?').get(pMain.id) as { n: number }
    ).n;
    assert.equal(notesAfterUndo, 0);

    // -----------------------------------------------------------------------
    // M6: Project 30s Brief (0 internal IDs, isolated returns 404)
    // -----------------------------------------------------------------------
    const briefRes = await app.fetch(
      new Request(`http://127.0.0.1/api/projects/${pMain.id}/brief?days=7`, { headers: auth })
    );
    assert.equal(briefRes.status, 200);
    const briefJson = (await briefRes.json()) as { ok: boolean; brief: ProjectBrief };
    assert.equal(briefJson.ok, true);
    assert.ok(briefJson.brief.plainText.includes('智慧政务一期'));
    assert.ok(!/(prj_|tsk_|evt_|not_|cap_|ibx_)/.test(briefJson.brief.plainText));
    assert.ok(!/(prj_|tsk_|evt_|not_|cap_|ibx_)/.test(briefJson.brief.markdown));

    const isoBrief = await app.fetch(
      new Request(`http://127.0.0.1/api/projects/${pIso.id}/brief`, { headers: auth })
    );
    assert.equal(isoBrief.status, 404);

    // -----------------------------------------------------------------------
    // M7: Effort Ledger deterministic attribution + 0 isolated leakage
    // -----------------------------------------------------------------------
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: pMain.id,
        title: '核心模块代码走查',
        scheduledDate: '2026-12-28',
        scheduledStart: '10:00',
        scheduledEnd: '12:00',
      },
    });
    actionEngine.execute({
      actionName: 'event.create',
      actor,
      via: 'web',
      payload: {
        projectId: pMain.id,
        title: '客户周例会同步',
        startDate: '2026-12-28',
        endDate: '2026-12-28',
        startTime: '14:00',
        endTime: '15:00',
        category: 'meeting',
      },
    });
    // Isolated project task block & event that MUST NOT appear in effort ledger
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: pIso.id,
        title: 'SECRET_ISO_V31 机密排期',
        scheduledDate: '2026-12-28',
        scheduledStart: '15:00',
        scheduledEnd: '17:00',
      },
    });

    const ledgerRes = await app.fetch(
      new Request('http://127.0.0.1/api/review/effort-ledger?period=week&date=2026-12-28', {
        headers: auth,
      })
    );
    assert.equal(ledgerRes.status, 200);
    const ledgerText = await ledgerRes.text();
    assert.ok(!ledgerText.includes('SECRET_ISO_V31'), 'Effort ledger must NEVER leak isolated project data');
    const ledgerJson = JSON.parse(ledgerText) as { ok: boolean; ledger: EffortLedger };
    assert.equal(ledgerJson.ok, true);
    assert.equal(ledgerJson.ledger.scheduledBlockMinutes, 120);
    assert.equal(ledgerJson.ledger.calendarMeetingMinutes, 60);
    assert.equal(ledgerJson.ledger.estimatedTaskMinutes, 45);
    assert.equal(ledgerJson.ledger.hasEstimatedData, true);
    assert.equal(ledgerJson.ledger.totalMinutes, 225);
    assert.equal(ledgerJson.ledger.fragmentation.totalMeetings, 1);

    const adviceRes = (await (
      await app.fetch(
        new Request('http://127.0.0.1/api/review/effort-ledger/advice', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ period: 'week', date: '2026-12-28' }),
        })
      )
    ).json()) as { ok: boolean; advice: string[] };
    assert.equal(adviceRes.ok, true);
    assert.equal(adviceRes.advice.length, 3);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V3.1 audit regressions: widget:rw capture.create succeeds without note.create, shutdown preview excludes isolated projects/tasks/notes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v31-audit-'));
  try {
    const db = openDatabase(join(dir, 'v3.sqlite'), { initSchema: true });
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    const { app, actionEngine } = createApiApp({ db });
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

    // widget:rw token can call capture.create, but note.create stays denied
    const widgetTok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'widget-rw-audit',
      scopes: ['widget:rw'],
      allowDirectWrite: true,
    });
    const widgetHeaders = {
      Authorization: `Bearer ${widgetTok.plainToken}`,
      'Content-Type': 'application/json',
    };
    const capRes = await app.fetch(
      new Request('http://127.0.0.1/api/actions/capture.create', {
        method: 'POST',
        headers: widgetHeaders,
        body: JSON.stringify({
          via: 'widget',
          payload: { content: 'widget 令牌快速捕获' },
        }),
      })
    );
    assert.equal(capRes.status, 200);
    const capJson = (await capRes.json()) as {
      ok: boolean;
      data: { capture: { id: string; content: string } };
    };
    assert.equal(capJson.ok, true);
    assert.equal(capJson.data.capture.content, 'widget 令牌快速捕获');

    const noteDeniedRes = await app.fetch(
      new Request('http://127.0.0.1/api/actions/note.create', {
        method: 'POST',
        headers: widgetHeaders,
        body: JSON.stringify({
          via: 'widget',
          payload: { content: 'widget 不应能写随手记' },
        }),
      })
    );
    assert.equal(noteDeniedRes.status, 403);

    // Isolated project with task + completed task + note on the preview date
    const pMain = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '主项目', client: '正常客户' },
    }).data.project as { id: string };
    const pIso = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: {
        name: 'SECRET_ISO_V31 隔离项目',
        client: '机密客户',
        aiScopePolicy: 'isolated',
      },
    }).data.project as { id: string };

    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: pIso.id,
        title: 'SECRET_ISO_V31 隔离未完成任务',
        priority: '高',
        dueDate: '2026-12-28',
        scheduledDate: '2026-12-28',
        scheduledStart: '10:00',
        scheduledEnd: '11:00',
        pinnedTop3Date: '2026-12-28',
      },
    });
    const isoDoneTask = actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: pIso.id,
        title: 'SECRET_ISO_V31 隔离已完成任务',
      },
    }).data.task as { id: string };
    actionEngine.execute({
      actionName: 'task.toggle_done',
      actor,
      via: 'web',
      payload: { id: isoDoneTask.id, done: true },
    });
    db.prepare(
      `UPDATE tasks SET completed_at = ?, updated_at = ? WHERE id = ?`
    ).run('2026-12-28T09:00:00Z', '2026-12-28T09:00:00Z', isoDoneTask.id);

    db.prepare(
      `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
       VALUES (?, ?, ?, '其他', ?, 0, 1, ?, ?)`
    ).run(
      'not_iso_secret_v31',
      boot.user.id,
      pIso.id,
      'SECRET_ISO_V31 隔离笔记',
      '2026-12-28T08:00:00Z',
      '2026-12-28T08:00:00Z'
    );
    db.prepare(
      `INSERT INTO notes (id, owner_id, project_id, category, content, pinned, version, created_at, updated_at)
       VALUES (?, ?, ?, '其他', ?, 0, 1, ?, ?)`
    ).run(
      'not_main_v31',
      boot.user.id,
      pMain.id,
      '正常项目笔记',
      '2026-12-28T08:30:00Z',
      '2026-12-28T08:30:00Z'
    );

    const fullTok = createUserApiToken(db, {
      userId: boot.user.id,
      name: 'shutdown-audit-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const previewRes = await app.fetch(
      new Request('http://127.0.0.1/api/shutdown/preview?date=2026-12-28', {
        headers: { Authorization: `Bearer ${fullTok.plainToken}` },
      })
    );
    assert.equal(previewRes.status, 200);
    const previewText = await previewRes.text();
    assert.ok(
      !previewText.includes('SECRET_ISO_V31'),
      `Shutdown preview leaked isolated data: ${previewText}`
    );
    const previewJson = JSON.parse(previewText) as {
      ok: boolean;
      progressDrafts: Array<{ projectId: string | null; draftContent: string }>;
    };
    assert.equal(previewJson.ok, true);
    assert.ok(
      previewJson.progressDrafts.some(
        (d) => d.projectId === pMain.id && d.draftContent.includes('正常项目笔记')
      )
    );
    assert.ok(!previewJson.progressDrafts.some((d) => d.projectId === pIso.id));

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
