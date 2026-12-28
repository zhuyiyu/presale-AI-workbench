import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { defaultAiPolicyForRole, defaultModuleFlagsForRole, type Actor } from '@workbench/shared';
import { createActionEngine } from '../src/actions/engine.js';
import {
  buildCompactSummary,
  humanizeActionError,
  normalizeSuggestion,
  refineTaskTitleAndNote,
} from '../src/actions/suggestion-normalizer.js';
import { openDatabase } from '../src/db/client.js';
import { migrateV2ToV3 } from '../src/db/migrate-v2-to-v3.js';
import { DomainError } from '../src/db/repositories.js';
import { SseHub } from '../src/sse/hub.js';

function createTestContext() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-ai-confirm-'));
  const dbPath = join(dir, 'test.sqlite');
  const db = openDatabase(dbPath, { initSchema: true });
  const sse = new SseHub();
  const engine = createActionEngine(db, sse);
  const ts = new Date().toISOString();

  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, status, module_flags_json, ai_policy_json, created_at, updated_at)
     VALUES ('usr_1', 'admin', 'Admin', 'hash', 'super_admin', 'active', ?, ?, ?, ?)`
  ).run(
    JSON.stringify(defaultModuleFlagsForRole('super_admin')),
    JSON.stringify(defaultAiPolicyForRole('super_admin')),
    ts,
    ts
  );

  const actor: Actor = {
    userId: 'usr_1',
    username: 'admin',
    displayName: 'Admin',
    role: 'super_admin',
    status: 'active',
    moduleFlags: defaultModuleFlagsForRole('super_admin'),
    aiPolicy: defaultAiPolicyForRole('super_admin'),
    authType: 'session',
    allowDirectWrite: false,
    tenantId: 'default',
  };

  const cleanup = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, db, engine, actor, ts, cleanup };
}

test('refineTaskTitleAndNote moves verbose trailing parenthetical into note', () => {
  const r = refineTaskTitleAndNote(
    '确认 1-04 投标递交方式（安排代投人或提前于 12-31 递交）',
    ''
  );
  assert.equal(r.refined, true);
  assert.equal(r.title, '确认 1-04 投标递交方式');
  assert.equal(r.note, '安排代投人或提前于 12-31 递交');

  const kept = refineTaskTitleAndNote('修订技术偏离表（初稿）', '已有备注');
  assert.equal(kept.refined, false);
  assert.equal(kept.title, '修订技术偏离表（初稿）');
});

test('buildCompactSummary shrinks bloated truncated progress walls', () => {
  const longWall =
    '旧进展：技术文件初稿已完成并提交内部评审…[已截断] → 新进展：已完成一轮评审意见修改，等待客户确认最终版参数并安排下一步封标事宜，预计下周一完成';
  const summary = buildCompactSummary(
    'project.update_progress',
    { id: 'prj_1', progressSummary: '已完成一轮评审修改' },
    longWall,
    '某医院双活扩容项目'
  );
  assert.ok(summary.length <= 45, `expected compact summary, got: ${summary}`);
  assert.ok(summary.includes('更新项目'), `got: ${summary}`);
  assert.ok(!summary.includes('[已截断]'));
});

test('normalizeSuggestion handles V2 aliases, nulls, enums, and auto-fills scheduledEnd', () => {
  const norm = normalizeSuggestion({
    actionName: 'create_task',
    projectId: 'prj_demo',
    payload: {
      title: '催绿盟确认 WAF 参数（含授权与版本说明）',
      due: '2026-12-30',
      followUp: '2026-12-28',
      priority: 'high',
      status: 'pending',
      waitingFor: '绿盟售前',
      note: null,
      waiting: true,
    },
    todayYmd: '2026-12-26',
  });
  assert.equal(norm.ok, true);
  if (!norm.ok) return;
  assert.equal(norm.actionName, 'task.create');
  assert.equal(norm.wasLegacy, true);
  assert.equal(norm.payload.dueDate, '2026-12-30');
  assert.equal(norm.payload.followUpDate, '2026-12-28');
  assert.equal(norm.payload.priority, '高');
  assert.equal(norm.payload.status, 'waiting');
  assert.equal(norm.payload.title, '催绿盟确认 WAF 参数');
  assert.equal(norm.payload.note, '含授权与版本说明');

  // Contrast cases for waiting / status / followUpDate semantics
  const normalTodo = normalizeSuggestion({
    actionName: 'create_task',
    payload: { title: '普通待办', status: 'pending', due: '2026-12-30' },
  });
  assert.equal(normalTodo.ok, true);
  if (normalTodo.ok) assert.equal(normalTodo.payload.status, 'todo');

  const cancelWaiting = normalizeSuggestion({
    actionName: 'update_task',
    payload: { taskId: 'tsk_1', status: 'waiting', waiting: false },
  });
  assert.equal(cancelWaiting.ok, true);
  if (cancelWaiting.ok) {
    assert.equal(cancelWaiting.payload.status, 'todo');
    assert.equal(cancelWaiting.payload.waitingFor, '');
  }

  const doneConflict = normalizeSuggestion({
    actionName: 'update_task',
    payload: { taskId: 'tsk_1', status: 'done', waiting: true },
  });
  assert.equal(doneConflict.ok, false);

  // P1-2: bare English action names in legacy V2 summaries are replaced with clean Chinese
  assert.equal(
    buildCompactSummary('project.update_progress', { id: 'prj_1', progressSummary: '已评审' }, 'project_progress', '双活项目'),
    '更新项目 · 双活项目（进展）'
  );
  assert.equal(
    buildCompactSummary('task.create', { title: '核对参数' }, '~ 修改 create_task'),
    '新增任务 · 核对参数'
  );
  assert.equal(
    buildCompactSummary('task.set_top3', { taskIds: ['a', 'b'] }, 'top3'),
    '设今日重点 · 2 项任务'
  );

  const sched = normalizeSuggestion({
    actionName: 'schedule_task',
    payload: {
      taskId: 'tsk_1',
      scheduledDate: '2026-12-28',
      scheduledStart: '14:00',
    },
  });
  assert.equal(sched.ok, true);
  if (sched.ok) {
    assert.equal(sched.actionName, 'task.schedule_block');
    assert.equal(sched.payload.id, 'tsk_1');
    assert.equal(sched.payload.scheduledEnd, '15:00');
  }

  const bad = normalizeSuggestion({ actionName: 'nonexistent_action', payload: {} });
  assert.equal(bad.ok, false);
});

test('inbox.propose rejects unknown actions, hallucinated IDs, and isolated projects in global scope', () => {
  const { db, engine, actor, cleanup } = createTestContext();
  try {
    // Create an isolated project
    const isoProj = engine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '绝密项目', aiScopePolicy: 'isolated' },
    });
    const isoProjId = (isoProj.data.project as { id: string }).id;

    // 1. Unknown action
    assert.throws(
      () =>
        engine.execute({
          actionName: 'inbox.propose',
          actor,
          via: 'web',
          payload: { targetAction: 'magic_wizard', payload: {} },
        }),
      /不支持的操作类型/
    );

    // 2. Hallucinated task ID
    assert.throws(
      () =>
        engine.execute({
          actionName: 'inbox.propose',
          actor,
          via: 'web',
          payload: {
            targetAction: 'task.update',
            payload: { id: 'tsk_does_not_exist', priority: '高' },
          },
        }),
      /目标任务不存在/
    );

    // 3. Isolated project in global AI scope
    assert.throws(
      () =>
        engine.execute({
          actionName: 'inbox.propose',
          actor,
          via: 'web',
          payload: {
            projectId: isoProjId,
            targetAction: 'task.create',
            payload: { title: '泄密测试任务' },
            source: { via: 'ai_chat', scopeId: 'global' },
          },
        }),
      /隐私隔离/
    );
  } finally {
    cleanup();
  }
});

test('runtime inbox.confirm executes already-migrated V2 legacy rows (project_progress, create_task, multi-task top3) and supports undo', () => {
  const { db, engine, actor, ts, cleanup } = createTestContext();
  try {
    const pRes = engine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: { name: '医疗双活项目' },
    });
    const projectId = (pRes.data.project as { id: string }).id;

    const t1 = (
      engine.execute({
        actionName: 'task.create',
        actor,
        via: 'web',
        payload: { projectId, title: '修订技术偏离表' },
      }).data.task as { id: string }
    ).id;
    const t2 = (
      engine.execute({
        actionName: 'task.create',
        actor,
        via: 'web',
        payload: { projectId, title: '核对标书盖章页' },
      }).data.task as { id: string }
    ).id;

    // Directly insert legacy V2.5 rows mimicking Staging DB
    const insertLegacy = db.prepare(
      `INSERT INTO inbox_suggestions (
         id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'pending', '{}', ?, ?, ?, ?)`
    );

    insertLegacy.run(
      'ibx_v2_prog',
      actor.userId,
      projectId,
      'project_progress',
      JSON.stringify({ projectId, progress: '已完成技术方案初稿', nextStep: '周三找原厂复核' }),
      '更新项目进展',
      ts,
      ts
    );
    insertLegacy.run(
      'ibx_v2_task',
      actor.userId,
      projectId,
      'create_task',
      JSON.stringify({
        projectId,
        title: '联系客户确认递交地点（提前一天核对门禁）',
        due: '2026-12-30',
        priority: 'high',
      }),
      '新建任务',
      ts,
      ts
    );
    insertLegacy.run(
      'ibx_v2_top3',
      actor.userId,
      null,
      'top3',
      JSON.stringify({ taskIds: [t1, t2], date: '2026-12-26' }),
      '设置今日 TOP3',
      ts,
      ts
    );

    // Confirm project_progress
    const cProg = engine.execute({ actionName: 'inbox.confirm', actor, payload: { id: 'ibx_v2_prog' } });
    assert.equal(cProg.ok, true);
    const progRow = db.prepare('SELECT progress_summary, next_step FROM projects WHERE id = ?').get(projectId) as {
      progress_summary: string;
      next_step: string;
    };
    assert.equal(progRow.progress_summary, '已完成技术方案初稿');
    assert.equal(progRow.next_step, '周三找原厂复核');

    // Confirm create_task (historical row preserves stored title at confirm time)
    const cTask = engine.execute({ actionName: 'inbox.confirm', actor, payload: { id: 'ibx_v2_task' } });
    assert.equal(cTask.ok, true);
    const createdTask = cTask.data.applied as { task: { title: string; due_date: string; priority: string; note: string } };
    assert.equal(createdTask.task.title, '联系客户确认递交地点（提前一天核对门禁）');
    assert.equal(createdTask.task.due_date, '2026-12-30');
    assert.equal(createdTask.task.priority, '高');

    // Confirm multi-task top3
    const cTop3 = engine.execute({ actionName: 'inbox.confirm', actor, payload: { id: 'ibx_v2_top3' } });
    assert.equal(cTop3.ok, true);
    assert.ok(cTop3.batchId, 'multi-task top3 must emit a single undoable batchId');
    const r1 = db.prepare('SELECT pinned_top3_date FROM tasks WHERE id = ?').get(t1) as { pinned_top3_date: string };
    const r2 = db.prepare('SELECT pinned_top3_date FROM tasks WHERE id = ?').get(t2) as { pinned_top3_date: string };
    assert.equal(r1.pinned_top3_date, '2026-12-26');
    assert.equal(r2.pinned_top3_date, '2026-12-26');

    // Undo multi-task top3 restores both tasks cleanly
    engine.execute({ actionName: 'inbox.undo', actor, payload: { batchId: cTop3.batchId } });
    const u1 = db.prepare('SELECT pinned_top3_date FROM tasks WHERE id = ?').get(t1) as { pinned_top3_date: string };
    const u2 = db.prepare('SELECT pinned_top3_date FROM tasks WHERE id = ?').get(t2) as { pinned_top3_date: string };
    assert.equal(u1.pinned_top3_date, '');
    assert.equal(u2.pinned_top3_date, '');

    // Double confirm yields humanized Chinese error
    assert.throws(
      () => engine.execute({ actionName: 'inbox.confirm', actor, payload: { id: 'ibx_v2_top3' } }),
      /已确认生效/
    );
  } finally {
    cleanup();
  }
});

test('migrate-v2-to-v3 normalizes legacy inbox action names and fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-mig-inbox-'));
  const srcPath = join(dir, 'v2.sqlite');
  const dstPath = join(dir, 'v3.sqlite');
  try {
    const src = new DatabaseSync(srcPath);
    src.exec('CREATE TABLE app_state (id INTEGER PRIMARY KEY, data TEXT)');
    const state = {
      projects: [{ id: 'p1', name: '测试项目', type: '通用项目', stage: '进行中' }],
      tasks: [{ id: 't1', projectId: 'p1', title: '任务A' }],
      events: [],
      notes: [],
      inbox: [
        {
          id: 'old_1',
          projectId: 'p1',
          action: 'project_progress',
          status: 'pending',
          payload: { projectId: 'p1', progress: '进展已推进', nextStep: '下一步核对' },
          summary: '更新进展',
          createdAt: '2026-12-21T10:00:00Z',
        },
        {
          id: 'old_2',
          projectId: 'p1',
          action: 'create_task',
          status: 'pending',
          payload: { projectId: 'p1', title: '新任务', due: '2026-12-29', priority: 'high' },
          summary: '新建任务',
          createdAt: '2026-12-21T10:05:00Z',
        },
        {
          id: 'old_3',
          action: 'top3',
          status: 'pending',
          payload: { taskIds: ['t1'] },
          summary: '设重点',
          createdAt: '2026-12-21T10:10:00Z',
        },
      ],
    };
    src.prepare('INSERT INTO app_state (id, data) VALUES (1, ?)').run(JSON.stringify(state));
    src.close();

    const report = migrateV2ToV3({ sourceDbPath: srcPath, targetDbPath: dstPath });
    assert.equal(report.ok, true);

    const dst = new DatabaseSync(dstPath, { readOnly: true });
    const rows = dst
      .prepare('SELECT id, action_name, payload_json FROM inbox_suggestions ORDER BY id')
      .all() as Array<{ id: string; action_name: string; payload_json: string }>;
    dst.close();

    assert.equal(rows[0]?.action_name, 'project.update_progress');
    assert.equal(rows[1]?.action_name, 'task.create');
    assert.equal(rows[2]?.action_name, 'task.set_top3');
    const p1 = JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
    assert.equal(p1.progressSummary, '进展已推进');
    const p2 = JSON.parse(rows[1]!.payload_json) as Record<string, unknown>;
    assert.equal(p2.dueDate, '2026-12-29');
    assert.equal(p2.priority, '高');
    const p3 = JSON.parse(rows[2]!.payload_json) as Record<string, unknown>;
    assert.equal(p3.id, 't1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('humanizeActionError translates raw English errors into plain Chinese', () => {
  assert.equal(
    humanizeActionError(new DomainError(404, 'not_found', 'Task not found')).message,
    '目标任务不存在或已被删除'
  );
  assert.equal(
    humanizeActionError(new DomainError(404, 'not_found', '未知操作：top3')).message,
    '暂不支持执行该建议类型，请编辑或忽略'
  );
});
