import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { defaultAiPolicyForRole, defaultModuleFlagsForRole, type Actor } from '@workbench/shared';
import { createActionEngine } from '../src/actions/engine.js';
import { buildCompactSummary } from '../src/actions/suggestion-normalizer.js';
import { filterAndDedupeAiSuggestions } from '../src/ai/context-builder.js';
import type { RelayBridge } from '../src/ai/relay-bridge.js';
import { createApiApp } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { migrateV2ToV3 } from '../src/db/migrate-v2-to-v3.js';
import { listInboxSuggestions } from '../src/routes/workspace-shared.js';
import { SseHub } from '../src/sse/hub.js';

function makeActor(userId: string): Actor {
  return {
    userId,
    username: userId,
    displayName: userId,
    role: 'super_admin',
    status: 'active',
    authType: 'session',
    moduleFlags: defaultModuleFlagsForRole('super_admin'),
    aiPolicy: defaultAiPolicyForRole('super_admin'),
    allowDirectWrite: false,
    tenantId: 'default',
  };
}

function makeFixture(t: test.TestContext) {
  const db = openDatabase(':memory:', { initSchema: true });
  t.after(() => db.close());
  const user = createUser(db, {
    username: 'review-owner',
    password: 'StrongPassword#123',
    role: 'super_admin',
  });
  const actor = makeActor(user.id);
  const sseHub = new SseHub();
  const engine = createActionEngine(db, sseHub);
  return { db, user, actor, sseHub, engine };
}

test('P1-2: Bearer token with allowDirectWrite=false cannot bypass gate via via="web"', async (t) => {
  const { db, user, engine } = makeFixture(t);
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'propose-only',
    scopes: ['full'],
    allowDirectWrite: false,
  });
  const taskId = (
    engine.execute({
      actionName: 'task.create',
      actor: makeActor(user.id),
      payload: { title: '受保护任务' },
    }).data.task as { id: string }
  ).id;
  const { app } = createApiApp({ db });
  const res = await app.request('http://127.0.0.1/api/actions/task.update', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok.plainToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      via: 'web',
      payload: { id: taskId, note: '尝试绕过' },
    }),
  });
  assert.equal(res.status, 403);
  const body = (await res.json()) as { code: string };
  assert.equal(body.code, 'direct_write_disabled');
  const row = db.prepare('SELECT note FROM tasks WHERE id = ?').get(taskId) as { note: string };
  assert.equal(row.note, '');
});

test('P1-3: dateless top3 from AI or stored legacy rows stay visible; invalid legacy rows are visible & ignorable but not confirmable', (t) => {
  const { db, actor, engine } = makeFixture(t);
  const taskId = (
    engine.execute({
      actionName: 'task.create',
      actor,
      payload: { title: '重点候选任务' },
    }).data.task as { id: string }
  ).id;

  // 1) AI candidate top3 without date
  const filtered = filterAndDedupeAiSuggestions(
    db,
    actor,
    [{ actionName: 'task.set_top3', payload: { id: taskId } }],
    { isGlobalScope: true }
  );
  assert.equal(filtered.length, 1);

  // 2) Stored legacy dateless top3 row
  const ts = '2026-12-20T08:00:00.000Z';
  db.prepare(
    `INSERT INTO inbox_suggestions (
       id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at
     ) VALUES (?, ?, NULL, 'top3', 'pending', '{}', ?, '设今日重点', ?, ?)`
  ).run('ibx_dateless_top3', actor.userId, JSON.stringify({ taskIds: [taskId] }), ts, ts);

  // 3) Invalid legacy row (decompose_tasks)
  db.prepare(
    `INSERT INTO inbox_suggestions (
       id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at
     ) VALUES (?, ?, NULL, 'decompose_tasks', 'pending', ?, '{}', '旧版建议已失效', ?, ?)`
  ).run(
    'ibx_legacy_invalid',
    actor.userId,
    JSON.stringify({ legacyV2: true, invalidReasonZh: '旧版「拆分任务」建议已失效，请重新生成' }),
    ts,
    ts
  );

  const visible = listInboxSuggestions(db, actor.userId, 'pending');
  assert.ok(visible.some((x) => x.id === 'ibx_dateless_top3'));
  assert.ok(visible.some((x) => x.id === 'ibx_legacy_invalid'));

  // Invalid legacy row cannot be confirmed, but can be ignored
  assert.throws(
    () => engine.execute({ actionName: 'inbox.confirm', actor, payload: { id: 'ibx_legacy_invalid' } }),
    /失效/
  );
  const ignored = engine.execute({ actionName: 'inbox.ignore', actor, payload: { id: 'ibx_legacy_invalid' } });
  assert.equal(ignored.ok, true);
});

test('P1-4: legacy V2 project_progress with source.before/baseProject confirms when unchanged and rejects 409 when changed', (t) => {
  const { db, actor, engine } = makeFixture(t);
  const projId = (
    engine.execute({
      actionName: 'project.create',
      actor,
      payload: {
        name: '双活项目',
        progressSummary: '旧进展内容',
        nextStep: '旧下一步',
        dueDate: '2026-12-30',
      },
    }).data.project as { id: string }
  ).id;

  const ts = '2026-12-26T09:00:00.000Z';
  const source = {
    legacyV2: true,
    before: { progress: '旧进展内容', next: '旧下一步', due: '2026-12-30' },
    baseProject: { fields: { progress: '旧进展内容', nextStep: '旧下一步' } },
  };
  db.prepare(
    `INSERT INTO inbox_suggestions (
       id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at
     ) VALUES (?, ?, ?, 'project_progress', 'pending', ?, ?, '更新项目进展', ?, ?)`
  ).run(
    'ibx_v2_proj_ok',
    actor.userId,
    projId,
    JSON.stringify(source),
    JSON.stringify({ projectId: projId, progress: '新进展内容', nextStep: '新下一步' }),
    ts,
    ts
  );

  // Unchanged project confirms cleanly
  const confirmed = engine.execute({ actionName: 'inbox.confirm', actor, payload: { id: 'ibx_v2_proj_ok' } });
  assert.equal(confirmed.ok, true);
  const updatedProj = db.prepare('SELECT progress_summary, next_step FROM projects WHERE id = ?').get(projId) as {
    progress_summary: string;
    next_step: string;
  };
  assert.equal(updatedProj.progress_summary, '新进展内容');
  assert.equal(updatedProj.next_step, '新下一步');

  // Insert another suggestion with stale before snapshot -> must reject 409
  db.prepare(
    `INSERT INTO inbox_suggestions (
       id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at
     ) VALUES (?, ?, ?, 'project_progress', 'pending', ?, ?, '更新项目进展', ?, ?)`
  ).run(
    'ibx_v2_proj_stale',
    actor.userId,
    projId,
    JSON.stringify(source),
    JSON.stringify({ projectId: projId, progress: '冲突进展' }),
    ts,
    ts
  );
  assert.throws(
    () => engine.execute({ actionName: 'inbox.confirm', actor, payload: { id: 'ibx_v2_proj_stale' } }),
    (err: unknown) => (err as { code?: string }).code === 'version_conflict'
  );
});

test('P1-5: migrateV2ToV3 maps pending+waiting task status combinations properly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb5-mig-wait-'));
  const srcPath = join(dir, 'v2.sqlite');
  const dstPath = join(dir, 'v3.sqlite');
  try {
    const src = new DatabaseSync(srcPath);
    src.exec('CREATE TABLE app_state (id INTEGER PRIMARY KEY, data TEXT)');
    src.prepare('INSERT INTO app_state (id, data) VALUES (1, ?)').run(
      JSON.stringify({
        projects: [],
        tasks: [
          { id: 't_pw', title: '等待任务', status: 'pending', waiting: true },
          { id: 't_p', title: '普通待办', status: 'pending' },
          { id: 't_pf', title: '明确非等待', status: 'pending', waiting: false },
        ],
        events: [],
        notes: [],
        inbox: [],
      })
    );
    src.close();

    const report = migrateV2ToV3({ sourceDbPath: srcPath, targetDbPath: dstPath });
    assert.equal(report.ok, true);

    const dst = new DatabaseSync(dstPath, { readOnly: true });
    const rows = dst.prepare('SELECT id, status FROM tasks ORDER BY id').all() as Array<{ id: string; status: string }>;
    dst.close();
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    assert.equal(byId.t_pw, 'waiting');
    assert.equal(byId.t_p, 'todo');
    assert.equal(byId.t_pf, 'todo');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-6: buildCompactSummary never leaks bare English action names or aliases', () => {
  assert.equal(buildCompactSummary('task.update', {}, 'task.update'), '调整任务');
  assert.equal(buildCompactSummary('task.create', {}, 'add_task'), '新增任务');
  assert.equal(buildCompactSummary('task.update', {}, 'edit_task'), '调整任务');
  assert.equal(buildCompactSummary('task.set_top3', {}, 'pin_top3'), '设今日重点');
  assert.equal(buildCompactSummary('task.schedule_block', {}, 'schedule_block'), '安排时间块');
  assert.equal(buildCompactSummary('doc.save', {}, 'save_doc'), '保存文档');
});

test('P1-7: inbox.update preserves historical top3 date, allows repairing invalid top3, and payloadOverride adding note avoids false 409', (t) => {
  const { db, actor, engine } = makeFixture(t);
  const doneTaskId = (
    engine.execute({
      actionName: 'task.create',
      actor,
      payload: { title: '已完成任务', status: 'done' },
    }).data.task as { id: string }
  ).id;
  const openTaskId = (
    engine.execute({
      actionName: 'task.create',
      actor,
      payload: { title: '未完成任务' },
    }).data.task as { id: string }
  ).id;

  const oldCreated = '2026-12-20T08:00:00.000Z';
  db.prepare(
    `INSERT INTO inbox_suggestions (
       id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at
     ) VALUES (?, ?, NULL, 'task.set_top3', 'pending', '{}', ?, '设重点', ?, ?)`
  ).run('ibx_top3_repair', actor.userId, JSON.stringify({ id: doneTaskId }), oldCreated, oldCreated);

  // Repair invalid top3 (done task -> open task) without drifting date to today
  const updated = engine.execute({
    actionName: 'inbox.update',
    actor,
    payload: { id: 'ibx_top3_repair', payload: { id: openTaskId } },
  });
  const sugg = updated.data.suggestion as { payload_json: string; source_json: string };
  const payloadObj = JSON.parse(sugg.payload_json) as { id: string; date: string };
  assert.equal(payloadObj.id, openTaskId);
  assert.equal(payloadObj.date, '2026-12-20');
  // P2-2: source_json must not expose baseline or legacyItem
  assert.equal('baseline' in JSON.parse(sugg.source_json), false);
  assert.equal('legacyItem' in JSON.parse(sugg.source_json), false);

  // (c) payloadOverride adding a new field (`note`) must NOT trigger false 409
  const prop = engine.execute({
    actionName: 'inbox.propose',
    actor,
    payload: { targetAction: 'task.update', payload: { id: openTaskId, priority: '高' } },
  });
  const propId = (prop.data.suggestion as { id: string }).id;
  const conf = engine.execute({
    actionName: 'inbox.confirm',
    actor,
    payload: { id: propId, payloadOverride: { note: '确认时补充备注' } },
  });
  assert.equal(conf.ok, true);
  const taskRow = db.prepare('SELECT priority, note FROM tasks WHERE id = ?').get(openTaskId) as {
    priority: string;
    note: string;
  };
  assert.equal(taskRow.priority, '高');
  assert.equal(taskRow.note, '确认时补充备注');
});

test('P2-1: assertFocus ignores done, cancelled, and deleted task IDs left in focus settings', (t) => {
  const { db, actor, engine } = makeFixture(t);
  const date = '2026-12-26';
  const doneId = (
    engine.execute({
      actionName: 'task.create',
      actor,
      payload: { title: '已完成占位', status: 'done' },
    }).data.task as { id: string }
  ).id;
  const t1 = (
    engine.execute({ actionName: 'task.create', actor, payload: { title: '有效任务1' } }).data.task as { id: string }
  ).id;
  const t2 = (
    engine.execute({ actionName: 'task.create', actor, payload: { title: '有效任务2' } }).data.task as { id: string }
  ).id;
  const t3 = (
    engine.execute({ actionName: 'task.create', actor, payload: { title: '有效任务3' } }).data.task as { id: string }
  ).id;

  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, 'focus', ?, '')`
  ).run(
    actor.userId,
    JSON.stringify({
      [date]: {
        items: [
          { taskId: 'deleted_task_id', locked: false },
          { taskId: doneId, locked: false },
        ],
      },
    })
  );

  for (const id of [t1, t2, t3]) {
    const res = engine.execute({ actionName: 'task.set_top3', actor, payload: { id, date, pinned: true } });
    assert.equal(res.ok, true);
  }
});

test('P2-3(a): project-scoped AI chat blocks cross-project suggestions and direct writes', async (t) => {
  const { db, user, engine } = makeFixture(t);
  const p1 = (engine.execute({ actionName: 'project.create', actor: makeActor(user.id), payload: { name: '项目A' } }).data.project as { id: string }).id;
  const p2 = (engine.execute({ actionName: 'project.create', actor: makeActor(user.id), payload: { name: '项目B' } }).data.project as { id: string }).id;
  const t1 = (engine.execute({ actionName: 'task.create', actor: makeActor(user.id), payload: { projectId: p1, title: 'A任务' } }).data.task as { id: string }).id;
  const t2 = (engine.execute({ actionName: 'task.create', actor: makeActor(user.id), payload: { projectId: p2, title: 'B任务' } }).data.task as { id: string }).id;

  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'chat-write',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const reply =
    '已分析\n```wb-suggestions\n' +
    JSON.stringify([
      { actionName: 'task.update', payload: { id: t2, note: '串台写入' }, intent: 'explicit_command' },
      { actionName: 'task.update', projectId: p2, payload: { id: t2, note: '串台建议' }, intent: 'suggestion' },
      { actionName: 'task.update', projectId: p1, payload: { id: t1, note: '本项目合法建议' }, intent: 'suggestion' },
    ]) +
    '\n```';
  const relayBridge = {
    isOnline: () => true,
    ask: async () => reply,
    askTurn: async () => ({ kind: 'text' as const, text: reply }),
    getCatalog: () => ({ defaultModel: 'mock', models: [] }),
    getConnectedAgent: () => null,
  } as unknown as RelayBridge;
  const { app } = createApiApp({ db, relayBridge });
  const res = await app.request('http://127.0.0.1/api/ai/chat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok.plainToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopeId: `project:${p1}`, message: '更新任务' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { suggestions: unknown[]; appliedReceipts: unknown[] };
  assert.equal(body.appliedReceipts.length, 0);
  assert.equal(body.suggestions.length, 1);
  assert.equal((db.prepare('SELECT note FROM tasks WHERE id = ?').get(t2) as { note: string }).note, '');
});

test('P2-3(b): agent/propose retry after dropping failed item does not duplicate valid item', async (t) => {
  const { db, user, engine } = makeFixture(t);
  const t1 = (engine.execute({ actionName: 'task.create', actor: makeActor(user.id), payload: { title: '有效任务' } }).data.task as { id: string }).id;
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'cli-propose',
    scopes: ['full'],
    allowDirectWrite: false,
  });
  const { app } = createApiApp({ db });
  const post = async (suggestions: unknown[]) => {
    const r = await app.request('http://127.0.0.1/api/agent/propose', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.plainToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ suggestions }),
    });
    return { status: r.status, body: (await r.json()) as { count: number; failures: string[] } };
  };
  const good = { actionName: 'task.update', payload: { id: t1, note: '幂等备注' } };
  const bad = { actionName: 'task.update', payload: { id: 'tsk_missing', note: '无效' } };

  const r1 = await post([bad, good]);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.count, 1);
  assert.equal(r1.body.failures.length, 1);

  const r2 = await post([good]);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.count, 1);
  const total = db.prepare('SELECT COUNT(*) AS n FROM inbox_suggestions').get() as { n: number };
  assert.equal(total.n, 1);
});

test('P1-1 (round 2): inbox.update refreshes stale summary, handles omitted summary, and sanitizes English action names', (t) => {
  const { actor, engine } = makeFixture(t);
  const prop = engine.execute({
    actionName: 'inbox.propose',
    actor,
    payload: {
      targetAction: 'task.create',
      payload: { title: '原始待办标题' },
      summaryZh: '新增任务 · 原始待办标题',
    },
  });
  const id = (prop.data.suggestion as { id: string }).id;

  // 1) Echoing old summaryZh while changing title refreshes summary to new title
  const r1 = engine.execute({
    actionName: 'inbox.update',
    actor,
    payload: {
      id,
      payload: { title: '修订技术偏离表' },
      summaryZh: '新增任务 · 原始待办标题',
    },
  });
  const s1 = (r1.data.suggestion as { summary_zh: string }).summary_zh;
  assert.ok(s1.includes('修订技术偏离表'), `expected refreshed summary, got: ${s1}`);
  assert.ok(!s1.includes('原始待办标题'));

  // 2) Omitting summaryZh refreshes summary automatically
  const r2 = engine.execute({
    actionName: 'inbox.update',
    actor,
    payload: {
      id,
      payload: { title: '核对标书盖章页' },
    },
  });
  const s2 = (r2.data.suggestion as { summary_zh: string }).summary_zh;
  assert.ok(s2.includes('核对标书盖章页'), `expected auto summary, got: ${s2}`);

  // 3) Passing a different custom Chinese summary preserves it
  const r3 = engine.execute({
    actionName: 'inbox.update',
    actor,
    payload: {
      id,
      payload: { title: '核对标书盖章页' },
      summaryZh: '人工确认前再核一次签章页',
    },
  });
  assert.equal((r3.data.suggestion as { summary_zh: string }).summary_zh, '人工确认前再核一次签章页');

  // 4) Passing raw English action name "task.update" is sanitized to Chinese
  const r4 = engine.execute({
    actionName: 'inbox.update',
    actor,
    payload: {
      id,
      payload: { title: '核对标书盖章页' },
      summaryZh: 'task.update',
    },
  });
  const s4 = (r4.data.suggestion as { summary_zh: string }).summary_zh;
  assert.ok(!/task\.update/i.test(s4), `raw English action leaked: ${s4}`);
  assert.ok(s4.includes('核对标书盖章页'), `expected Chinese summary, got: ${s4}`);
});

test('P1-2 (round 2): project-scoped chat normalizes before checking scope and blocks all 5 cross-project bypass variants', async (t) => {
  const { db, user, engine } = makeFixture(t);
  const p1 = (engine.execute({ actionName: 'project.create', actor: makeActor(user.id), payload: { name: '项目一' } }).data.project as { id: string }).id;
  const p2 = (engine.execute({ actionName: 'project.create', actor: makeActor(user.id), payload: { name: '项目二' } }).data.project as { id: string }).id;
  const t1 = (engine.execute({ actionName: 'task.create', actor: makeActor(user.id), payload: { projectId: p1, title: '项目一任务' } }).data.task as { id: string }).id;
  const t2 = (engine.execute({ actionName: 'task.create', actor: makeActor(user.id), payload: { projectId: p2, title: '项目二任务' } }).data.task as { id: string }).id;

  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'scope-bypass-check',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const reply =
    '已整理建议\n```wb-suggestions\n' +
    JSON.stringify([
      // Variant 1: task.update with snake_case project_id: p2
      { actionName: 'task.update', payload: { id: t1, project_id: p2, note: '绕过1' }, intent: 'suggestion' },
      // Variant 2: task.postpone with mixed taskIds [t1, t2]
      { actionName: 'task.postpone', payload: { taskIds: [t1, t2], dueDate: '2027-01-10' }, intent: 'suggestion' },
      // Variant 3: legacy top3 with mixed taskIds [t1, t2]
      { actionName: 'top3', payload: { taskIds: [t1, t2] }, intent: 'suggestion' },
      // Variant 4: legacy update_task targeting t2
      { actionName: 'update_task', payload: { id: t2, note: '绕过4' }, intent: 'explicit_command' },
      // Variant 5: legacy project_progress targeting p2
      { actionName: 'project_progress', payload: { id: p2, progress: '绕过5' }, intent: 'explicit_command' },
      // Valid suggestion inside p1
      { actionName: 'task.update', projectId: p1, payload: { id: t1, note: '合法更新' }, intent: 'suggestion' },
    ]) +
    '\n```';

  const relayBridge = {
    isOnline: () => true,
    ask: async () => reply,
    askTurn: async () => ({ kind: 'text' as const, text: reply }),
    getCatalog: () => ({ defaultModel: 'mock', models: [] }),
    getConnectedAgent: () => null,
  } as unknown as RelayBridge;

  const { app } = createApiApp({ db, relayBridge });
  const res = await app.request('http://127.0.0.1/api/ai/chat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok.plainToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopeId: `project:${p1}`, message: '梳理本项目' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    suggestions: Array<{ action_name: string; payload_json: string }>;
    appliedReceipts: unknown[];
  };
  assert.equal(body.appliedReceipts.length, 0);
  assert.equal(body.suggestions.length, 1);
  assert.equal(body.suggestions[0]?.action_name, 'task.update');
  const savedPayload = JSON.parse(body.suggestions[0]!.payload_json) as { id: string; note: string };
  assert.equal(savedPayload.id, t1);
  assert.equal(savedPayload.note, '合法更新');
  assert.equal((db.prepare('SELECT note FROM tasks WHERE id = ?').get(t2) as { note: string }).note, '');
  assert.equal((db.prepare('SELECT progress_summary FROM projects WHERE id = ?').get(p2) as { progress_summary: string }).progress_summary, '');
});
