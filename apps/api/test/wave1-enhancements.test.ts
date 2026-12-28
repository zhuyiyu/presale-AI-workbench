import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { Actor, User } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { buildGlobalAiContext, buildNaturalChineseSystemPrompt } from '../src/ai/context-builder.js';
import { RelayBridge } from '../src/ai/relay-bridge.js';
import type { AuthEnv } from '../src/auth/middleware.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import type { SseMutationEvent } from '../src/sse/hub.js';

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function postAction(
  app: Hono<AuthEnv>,
  token: string,
  name: string,
  payload: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ via: 'web', payload }),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

function makeActor(user: User): Actor {
  return {
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    moduleFlags: user.moduleFlags,
    aiPolicy: user.aiPolicy,
    authType: 'session',
    allowDirectWrite: true,
  };
}

function upsertSetting(db: DatabaseSync, userId: string, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, setting_key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`
  ).run(userId, key, JSON.stringify(value), new Date().toISOString());
}

test('Wave1 WP1.2: Relay connected agent metadata exposed across relay/status, ai/models, settings/ai with backward compatibility', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'relay-admin', password: 'RelayAdmin123!', role: 'super_admin' });
  const tok = createUserApiToken(db, {
    userId: sa.id,
    name: 'relay-admin-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const relayAgentToken = 'relay-wave1-token';
  const relayHeaders = { 'content-type': 'application/json', authorization: `Bearer ${relayAgentToken}` };
  const { app, relayBridge } = createApiApp({ db, relayAgentToken });

  try {
    const catalogRes = await app.request('http://127.0.0.1/api/relay/catalog', {
      method: 'POST',
      headers: relayHeaders,
      body: JSON.stringify({
        defaultModel: 'demo/model-a',
        models: [{ id: 'demo/model-a', label: 'Demo A' }],
        agent: {
          name: 'Demo Agent',
          driver: 'openai-compat',
          version: '1.2.0',
          host: 'local-box',
        },
      }),
    });
    assert.equal(catalogRes.status, 200);
    const catalogBody = (await catalogRes.json()) as {
      ok: boolean;
      defaultModel: string;
      agent: { name: string; driver: string; version?: string; host?: string; updatedAt?: string } | null;
      connectedAgent: { name: string; driver: string; version?: string; host?: string; updatedAt?: string } | null;
    };
    assert.equal(catalogBody.ok, true);
    assert.equal(catalogBody.defaultModel, 'demo/model-a');
    assert.equal(catalogBody.agent?.name, 'Demo Agent');
    assert.equal(catalogBody.agent?.driver, 'openai-compat');
    assert.equal(catalogBody.agent?.version, '1.2.0');
    assert.equal(catalogBody.agent?.host, 'local-box');
    assert.ok(catalogBody.agent?.updatedAt);

    const statusRes = await app.request('http://127.0.0.1/api/relay/status', {
      headers: { authorization: `Bearer ${relayAgentToken}` },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      online: boolean;
      connectedAgent: { name: string; driver: string; version?: string; host?: string; updatedAt?: string } | null;
      catalog: { agent?: { name: string; driver: string } | null };
    };
    assert.equal(statusBody.online, true);
    assert.equal(statusBody.connectedAgent?.name, 'Demo Agent');
    assert.equal(statusBody.connectedAgent?.driver, 'openai-compat');
    assert.equal(statusBody.connectedAgent?.version, '1.2.0');
    assert.equal(statusBody.connectedAgent?.host, 'local-box');
    assert.equal(statusBody.catalog.agent?.name, 'Demo Agent');

    const modelsRes = await app.request('http://127.0.0.1/api/ai/models', {
      headers: authHeaders(tok.plainToken),
    });
    assert.equal(modelsRes.status, 200);
    const modelsBody = (await modelsRes.json()) as {
      connectedAgent: { agentDisplayName: string; name?: string; driver?: string; version?: string } | null;
    };
    assert.equal(modelsBody.connectedAgent?.agentDisplayName, '个人 Agent');
    assert.equal(modelsBody.connectedAgent?.driver, undefined);
    assert.equal(modelsBody.connectedAgent?.version, '1.2.0');

    const aiSettingsRes = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: authHeaders(tok.plainToken),
    });
    assert.equal(aiSettingsRes.status, 200);
    const aiSettingsBody = (await aiSettingsRes.json()) as {
      connectedAgent: { agentDisplayName: string; name?: string; driver?: string; version?: string } | null;
    };
    assert.equal(aiSettingsBody.connectedAgent?.agentDisplayName, '个人 Agent');
    assert.equal(aiSettingsBody.connectedAgent?.driver, undefined);
    assert.equal(aiSettingsBody.connectedAgent?.version, '1.2.0');

    // Backward compatibility: omitting agent keeps the previously connected agent
    const omitRes = await app.request('http://127.0.0.1/api/relay/catalog', {
      method: 'POST',
      headers: relayHeaders,
      body: JSON.stringify({
        defaultModel: 'demo/model-b',
        models: [{ id: 'demo/model-b', label: 'Demo B' }],
      }),
    });
    assert.equal(omitRes.status, 200);
    const omitBody = (await omitRes.json()) as {
      agent: { name: string; driver: string } | null;
    };
    assert.equal(omitBody.agent?.name, 'Demo Agent');
    assert.equal(relayBridge.getConnectedAgent()?.name, 'Demo Agent');
    const statusAfterOmit = await app.request('http://127.0.0.1/api/relay/status', {
      headers: { authorization: `Bearer ${relayAgentToken}` },
    });
    const statusAfterOmitBody = (await statusAfterOmit.json()) as {
      connectedAgent: { name: string; driver: string } | null;
    };
    assert.equal(statusAfterOmitBody.connectedAgent?.name, 'Demo Agent');

    // Shallow clone isolation
    const snapshot = relayBridge.getConnectedAgent();
    assert.ok(snapshot);
    snapshot.name = 'Mutated';
    assert.equal(relayBridge.getConnectedAgent()?.name, 'Demo Agent');

    // Explicit null clears connected agent
    const clearRes = await app.request('http://127.0.0.1/api/relay/catalog', {
      method: 'POST',
      headers: relayHeaders,
      body: JSON.stringify({ agent: null }),
    });
    assert.equal(clearRes.status, 200);
    assert.equal(relayBridge.getConnectedAgent(), null);

    // Direct bridge usage without agent reported yet returns null
    const freshBridge = new RelayBridge();
    assert.equal(freshBridge.getConnectedAgent(), null);
    assert.equal(freshBridge.getCatalog().agent, null);
    freshBridge.close();
  } finally {
    db.close();
  }
});

test('Wave1 WP1.4: stage_templates CRUD, project.create default stage, AI context, SSE broadcast, and undo', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, { username: 'stages-user', password: 'StagesUser123!', role: 'member' });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'stages-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app, sseHub } = createApiApp({ db });
  const events: SseMutationEvent[] = [];
  const unsubscribe = sseHub.subscribe(user.id, (e) => events.push(e));

  try {
    // Invalid payloads are rejected with a clear Chinese validation message
    for (const badValue of [
      { items: [] },
      { items: [{ name: '', stages: [] }] },
      { items: [{ name: '无阶段模板', stages: [] }] },
      'not-json-object',
    ]) {
      const bad = await postAction(app, tok.plainToken, 'user.settings.update', {
        key: 'stage_templates',
        value: badValue,
      });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.code, 'validation_error');
      assert.equal(bad.body.error, '阶段模板格式无效，请至少保留一个有效模板和阶段');
    }

    // Create custom templates
    const createRes = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'stage_templates',
      value: {
        items: [
          { name: '研发交付', stages: ['需求澄清', '开发实现', '验收交付'] },
          { name: '通用项目', stages: ['立项', '执行', '收尾'] },
        ],
      },
    });
    assert.equal(createRes.status, 200);
    const createBody = createRes.body as {
      batchId?: string;
      data: { value: { items: Array<{ name: string; stages: string[] }> } };
    };
    assert.ok(createBody.batchId);
    assert.deepEqual(
      createBody.data.value.items.map((i) => ({ name: i.name, stages: i.stages })),
      [
        { name: '研发交付', stages: ['需求澄清', '开发实现', '验收交付'] },
        { name: '通用项目', stages: ['立项', '执行', '收尾'] },
      ]
    );

    // SSE mutation broadcast emitted for settings update
    assert.ok(
      events.some(
        (e) =>
          e.actionName === 'user.settings.update' &&
          e.entityType === 'settings' &&
          e.entityId === `${user.id}:stage_templates` &&
          e.batchId === createBody.batchId
      )
    );

    // GET /api/settings returns normalized stage_templates
    const settingsRes = await app.request('http://127.0.0.1/api/settings', {
      headers: authHeaders(tok.plainToken),
    });
    assert.equal(settingsRes.status, 200);
    const settingsBody = (await settingsRes.json()) as {
      settings: { stage_templates?: { items: Array<{ name: string; stages: string[] }> } };
    };
    assert.equal(settingsBody.settings.stage_templates?.items.length, 2);

    // project.create uses custom template's first stage by default
    const p1 = await postAction(app, tok.plainToken, 'project.create', {
      name: '研发交付项目',
      type: '研发交付',
    });
    assert.equal(p1.status, 200);
    const p1Project = (p1.body.data as { project: { type: string; stage: string } }).project;
    assert.equal(p1Project.type, '研发交付');
    assert.equal(p1Project.stage, '需求澄清');

    // Explicit stage still wins
    const p2 = await postAction(app, tok.plainToken, 'project.create', {
      name: '显式阶段项目',
      type: '研发交付',
      stage: '开发实现',
    });
    assert.equal(p2.status, 200);
    assert.equal((p2.body.data as { project: { stage: string } }).project.stage, '开发实现');

    // Legacy emoji type normalizes and falls back to built-in flow first stage
    const p3 = await postAction(app, tok.plainToken, 'project.create', {
      name: '旧类型项目',
      type: '💬 AI功能请求',
    });
    assert.equal(p3.status, 200);
    const p3Project = (p3.body.data as { project: { type: string; stage: string } }).project;
    assert.equal(p3Project.type, 'AI功能请求');
    assert.equal(p3Project.stage, '需求确认');

    // AI global context includes custom templates and prompt mentions them
    const aiCtx = buildGlobalAiContext(db, makeActor(user), '2026-12-25');
    assert.deepEqual(aiCtx.stageTemplates['研发交付'], ['需求澄清', '开发实现', '验收交付']);
    assert.deepEqual(aiCtx.stageTemplates['通用项目'], ['立项', '执行', '收尾']);
    const prompt = buildNaturalChineseSystemPrompt(aiCtx);
    assert.ok(prompt.includes('研发交付'));
    assert.ok(prompt.includes('需求澄清'));

    // Edit stages -> new batch; undo restores previous version
    const editRes = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'stage_templates',
      value: {
        items: [
          { name: '研发交付', stages: ['需求澄清', '开发实现', '上线发布', '验收交付'] },
          { name: '通用项目', stages: ['立项', '执行', '收尾'] },
        ],
      },
    });
    assert.equal(editRes.status, 200);
    const editBatchId = (editRes.body as { batchId?: string }).batchId;
    assert.ok(editBatchId);
    const afterEditCtx = buildGlobalAiContext(db, makeActor(user), '2026-12-25');
    assert.deepEqual(afterEditCtx.stageTemplates['研发交付'], [
      '需求澄清',
      '开发实现',
      '上线发布',
      '验收交付',
    ]);

    const undoEdit = await postAction(app, tok.plainToken, 'inbox.undo', {
      batchId: editBatchId,
    });
    assert.equal(undoEdit.status, 200);
    const restoredCtx = buildGlobalAiContext(db, makeActor(user), '2026-12-25');
    assert.deepEqual(restoredCtx.stageTemplates['研发交付'], ['需求澄清', '开发实现', '验收交付']);

    // Undo initial create -> setting row removed, defaults restored
    const undoCreate = await postAction(app, tok.plainToken, 'inbox.undo', {
      batchId: createBody.batchId,
    });
    assert.equal(undoCreate.status, 200);
    const rowAfterUndo = db
      .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'stage_templates'")
      .get(user.id) as { value_json: string } | undefined;
    assert.equal(rowAfterUndo, undefined);
    const defaultCtx = buildGlobalAiContext(db, makeActor(user), '2026-12-25');
    assert.deepEqual(defaultCtx.stageTemplates['通用项目'], ['需求调研', '方案编制', '执行推进', '验收交付']);

    // Clearing with null deletes row; undo restores previous normalized value
    const reCreate = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'stage_templates',
      value: { items: [{ name: '咨询交付', stages: ['启动', '交付'] }] },
    });
    assert.equal(reCreate.status, 200);
    const clearRes = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'stage_templates',
      value: null,
    });
    assert.equal(clearRes.status, 200);
    const clearBatchId = (clearRes.body as { batchId?: string }).batchId;
    assert.ok(clearBatchId);
    const clearedRow = db
      .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'stage_templates'")
      .get(user.id) as { value_json: string } | undefined;
    assert.equal(clearedRow, undefined);
    const undoClear = await postAction(app, tok.plainToken, 'inbox.undo', {
      batchId: clearBatchId,
    });
    assert.equal(undoClear.status, 200);
    const restoredRow = db
      .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'stage_templates'")
      .get(user.id) as { value_json: string } | undefined;
    assert.ok(restoredRow);
    assert.deepEqual(JSON.parse(restoredRow.value_json), {
      items: [{ name: '咨询交付', stages: ['启动', '交付'] }],
    });
  } finally {
    unsubscribe();
    db.close();
  }
});

test('Wave1 WP1.3: work_schedule setting normalizes and persists working hours and lunch break', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, { username: 'schedule-user', password: 'ScheduleUser123!', role: 'member' });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'schedule-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app } = createApiApp({ db });

  try {
    const res = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'work_schedule',
      value: {
        workStart: '8:30',
        workEnd: '17:45',
        lunchEnabled: true,
        lunchStart: '12:00',
        lunchEnd: '13:00',
      },
    });
    assert.equal(res.status, 200);
    const body = res.body as {
      data: { value: { workStart: string; workEnd: string; lunchEnabled: boolean; lunchStart: string; lunchEnd: string } };
    };
    assert.deepEqual(body.data.value, {
      workStart: '08:30',
      workEnd: '17:45',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
    });

    const settingsRes = await app.request('http://127.0.0.1/api/settings', {
      headers: authHeaders(tok.plainToken),
    });
    const settingsBody = (await settingsRes.json()) as {
      settings: { work_schedule?: { workStart: string; workEnd: string; lunchEnabled: boolean; lunchStart: string; lunchEnd: string } };
    };
    assert.deepEqual(settingsBody.settings.work_schedule, {
      workStart: '08:30',
      workEnd: '17:45',
      lunchEnabled: true,
      lunchStart: '12:00',
      lunchEnd: '13:00',
    });

    // Invalid ranges fall back to defaults while preserving explicit boolean flags
    const invalidRes = await postAction(app, tok.plainToken, 'user.settings.update', {
      key: 'work_schedule',
      value: {
        workStart: '18:00',
        workEnd: '09:00',
        lunchEnabled: false,
        lunchStart: 'nope',
        lunchEnd: '13:00',
      },
    });
    assert.equal(invalidRes.status, 200);
    const invalidBody = invalidRes.body as {
      data: { value: { workStart: string; workEnd: string; lunchEnabled: boolean; lunchStart: string; lunchEnd: string } };
    };
    assert.deepEqual(invalidBody.data.value, {
      workStart: '09:00',
      workEnd: '18:00',
      lunchEnabled: false,
      lunchStart: '12:00',
      lunchEnd: '13:00',
    });

    const persisted = db
      .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'work_schedule'")
      .get(user.id) as { value_json: string };
    assert.deepEqual(JSON.parse(persisted.value_json), invalidBody.data.value);
  } finally {
    db.close();
  }
});

test('Wave1 WP1.4: task.update and task.schedule_block support combined metadata + schedule updates atomically and undoably', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, { username: 'task-combo-user', password: 'TaskCombo123!', role: 'member' });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'task-combo-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app } = createApiApp({ db });

  try {
    const projRes = await postAction(app, tok.plainToken, 'project.create', {
      name: '组合更新项目',
      type: '通用项目',
    });
    assert.equal(projRes.status, 200);
    const projectId = (projRes.body.data as { project: { id: string } }).project.id;

    const otherProjRes = await postAction(app, tok.plainToken, 'project.create', {
      name: '目标项目',
      type: '通用项目',
    });
    assert.equal(otherProjRes.status, 200);
    const targetProjectId = (otherProjRes.body.data as { project: { id: string } }).project.id;

    const taskRes = await postAction(app, tok.plainToken, 'task.create', {
      projectId,
      title: '原始任务',
      priority: '低',
      note: '初始备注',
    });
    assert.equal(taskRes.status, 200);
    const taskId = (taskRes.body.data as { task: { id: string } }).task.id;

    // 1) task.update combined schedule + metadata in a single transaction/version bump
    const combined = await postAction(app, tok.plainToken, 'task.update', {
      id: taskId,
      baseVersion: 1,
      scheduledDate: '2026-12-26',
      scheduledStart: '09:00',
      scheduledEnd: '10:30',
      title: '组合更新后的任务',
      priority: '高',
      projectId: targetProjectId,
      dueDate: '2026-12-27',
      followUpDate: '2026-12-28',
      waitingFor: '客户反馈',
      note: '更新后的备注',
    });
    assert.equal(combined.status, 200);
    const combinedBatchId = (combined.body as { batchId?: string }).batchId;
    assert.ok(combinedBatchId);
    const updatedTask = (combined.body.data as {
      task: {
        version: number;
        scheduled_date: string;
        scheduled_start: string;
        scheduled_end: string;
        title: string;
        priority: string;
        project_id: string;
        due_date: string;
        follow_up_date: string;
        waiting_for: string;
        note: string;
      };
    }).task;
    assert.equal(updatedTask.version, 2);
    assert.equal(updatedTask.scheduled_date, '2026-12-26');
    assert.equal(updatedTask.scheduled_start, '09:00');
    assert.equal(updatedTask.scheduled_end, '10:30');
    assert.equal(updatedTask.title, '组合更新后的任务');
    assert.equal(updatedTask.priority, '高');
    assert.equal(updatedTask.project_id, targetProjectId);
    assert.equal(updatedTask.due_date, '2026-12-27');
    assert.equal(updatedTask.follow_up_date, '2026-12-28');
    assert.equal(updatedTask.waiting_for, '客户反馈');
    assert.equal(updatedTask.note, '更新后的备注');

    const batchRow = db
      .prepare('SELECT entries_json FROM change_batches WHERE id = ?')
      .get(combinedBatchId) as { entries_json: string };
    const entries = JSON.parse(batchRow.entries_json) as Array<{ entityType: string; entityId: string }>;
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.entityType, 'task');
    assert.equal(entries[0]?.entityId, taskId);

    const undoCombined = await postAction(app, tok.plainToken, 'inbox.undo', {
      batchId: combinedBatchId,
    });
    assert.equal(undoCombined.status, 200);
    const restoredTask = db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as {
      version: number;
      scheduled_date: string;
      scheduled_start: string;
      scheduled_end: string;
      title: string;
      priority: string;
      project_id: string;
      due_date: string;
      follow_up_date: string;
      waiting_for: string;
      note: string;
    };
    assert.equal(restoredTask.version, 3);
    assert.equal(restoredTask.scheduled_date, '');
    assert.equal(restoredTask.scheduled_start, '');
    assert.equal(restoredTask.scheduled_end, '');
    assert.equal(restoredTask.title, '原始任务');
    assert.equal(restoredTask.priority, '低');
    assert.equal(restoredTask.project_id, projectId);
    assert.equal(restoredTask.due_date, '');
    assert.equal(restoredTask.follow_up_date, '');
    assert.equal(restoredTask.waiting_for, '');
    assert.equal(restoredTask.note, '初始备注');

    // 2) task.schedule_block also accepts combined metadata fields atomically and undoably
    const scheduleCombined = await postAction(app, tok.plainToken, 'task.schedule_block', {
      id: taskId,
      baseVersion: 3,
      scheduledDate: '2026-12-29',
      scheduledStart: '14:00',
      scheduledEnd: '15:00',
      title: '排期并更新元数据',
      priority: '中',
      projectId: targetProjectId,
      dueDate: '2026-12-30',
      followUpDate: '2026-12-31',
      waitingFor: '方案确认',
      note: '排期备注',
    });
    assert.equal(scheduleCombined.status, 200);
    const scheduleBatchId = (scheduleCombined.body as { batchId?: string }).batchId;
    assert.ok(scheduleBatchId);
    const scheduledTask = (scheduleCombined.body.data as {
      task: {
        version: number;
        scheduled_date: string;
        scheduled_start: string;
        scheduled_end: string;
        title: string;
        priority: string;
        project_id: string;
        due_date: string;
        follow_up_date: string;
        waiting_for: string;
        note: string;
      };
    }).task;
    assert.equal(scheduledTask.version, 4);
    assert.equal(scheduledTask.scheduled_date, '2026-12-29');
    assert.equal(scheduledTask.scheduled_start, '14:00');
    assert.equal(scheduledTask.scheduled_end, '15:00');
    assert.equal(scheduledTask.title, '排期并更新元数据');
    assert.equal(scheduledTask.priority, '中');
    assert.equal(scheduledTask.project_id, targetProjectId);
    assert.equal(scheduledTask.due_date, '2026-12-30');
    assert.equal(scheduledTask.follow_up_date, '2026-12-31');
    assert.equal(scheduledTask.waiting_for, '方案确认');
    assert.equal(scheduledTask.note, '排期备注');

    const scheduleBatchRow = db
      .prepare('SELECT entries_json FROM change_batches WHERE id = ?')
      .get(scheduleBatchId) as { entries_json: string };
    const scheduleEntries = JSON.parse(scheduleBatchRow.entries_json) as Array<{ entityType: string }>;
    assert.equal(scheduleEntries.length, 1);
    assert.equal(scheduleEntries[0]?.entityType, 'task');

    const undoSchedule = await postAction(app, tok.plainToken, 'inbox.undo', {
      batchId: scheduleBatchId,
    });
    assert.equal(undoSchedule.status, 200);
    const afterScheduleUndo = db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as {
      version: number;
      scheduled_date: string;
      title: string;
      priority: string;
      project_id: string;
      note: string;
    };
    assert.equal(afterScheduleUndo.version, 5);
    assert.equal(afterScheduleUndo.scheduled_date, '');
    assert.equal(afterScheduleUndo.title, '原始任务');
    assert.equal(afterScheduleUndo.priority, '低');
    assert.equal(afterScheduleUndo.project_id, projectId);
    assert.equal(afterScheduleUndo.note, '初始备注');
  } finally {
    db.close();
  }
});

test('Wave1 WP1.5: GET /api/workspace/health-meta reports truthful snapshot & siyuan status', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, { username: 'health-user', password: 'HealthUser123!', role: 'member' });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'health-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app } = createApiApp({ db });

  const envKeys = ['WB_SNAPSHOT_DIR', 'SIYUAN_TOKEN', 'SIYUAN_API_TOKEN', 'SIYUAN_BASE_URL'] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const tempDirs: string[] = [];

  try {
    // Auth required
    const unauth = await app.request('http://127.0.0.1/api/workspace/health-meta');
    assert.equal(unauth.status, 401);

    // Initial in-memory DB with no snapshot dir and no heartbeat -> truthful "not enabled/unconfigured"
    const initialRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    assert.equal(initialRes.status, 200);
    const initialBody = (await initialRes.json()) as {
      ok: boolean;
      snapshot: { enabled: boolean; count: number; lastAt: string | null; label: string };
      siyuan: { configured: boolean; connected: boolean; lastSyncAt: string | null; label: string };
    };
    assert.equal(initialBody.ok, true);
    assert.deepEqual(initialBody.snapshot, {
      enabled: false,
      count: 0,
      lastAt: null,
      label: '未启用快照',
    });
    assert.deepEqual(initialBody.siyuan, {
      configured: false,
      connected: false,
      lastSyncAt: null,
      label: '思源未配置',
    });

    // Heartbeat with recent success
    upsertSetting(db, user.id, 'siyuan_heartbeat', {
      ok: true,
      lastSyncAt: '2026-12-25T08:30:00.000Z',
    });
    const syncedRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const syncedBody = (await syncedRes.json()) as {
      siyuan: { configured: boolean; connected: boolean; lastSyncAt: string | null; label: string };
    };
    assert.equal(syncedBody.siyuan.configured, false);
    assert.equal(syncedBody.siyuan.connected, true);
    assert.equal(syncedBody.siyuan.lastSyncAt, '2026-12-25T08:30:00.000Z');
    assert.equal(syncedBody.siyuan.label, '思源已同步 08:30');

    // Configured env var reflected
    process.env.SIYUAN_BASE_URL = 'http://127.0.0.1:6806';
    const configuredRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const configuredBody = (await configuredRes.json()) as {
      siyuan: { configured: boolean; connected: boolean; label: string };
    };
    assert.equal(configuredBody.siyuan.configured, true);
    assert.equal(configuredBody.siyuan.connected, true);
    assert.equal(configuredBody.siyuan.label, '思源已同步 08:30');

    // Heartbeat failure -> offline
    upsertSetting(db, user.id, 'siyuan_heartbeat', {
      ok: false,
      error: 'connection refused',
      updatedAt: '2026-12-25T09:10:00.000Z',
    });
    const offlineRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const offlineBody = (await offlineRes.json()) as {
      siyuan: { configured: boolean; connected: boolean; lastSyncAt: string | null; label: string };
    };
    assert.equal(offlineBody.siyuan.configured, true);
    assert.equal(offlineBody.siyuan.connected, false);
    assert.equal(offlineBody.siyuan.lastSyncAt, '2026-12-25T09:10:00.000Z');
    assert.equal(offlineBody.siyuan.label, '思源离线');

    // Configured but never synced -> offline; unconfigured with no heartbeat -> unconfigured
    db.prepare("DELETE FROM user_settings WHERE user_id = ? AND setting_key = 'siyuan_heartbeat'").run(user.id);
    const configuredOfflineRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const configuredOfflineBody = (await configuredOfflineRes.json()) as {
      siyuan: { configured: boolean; connected: boolean; label: string };
    };
    assert.equal(configuredOfflineBody.siyuan.configured, true);
    assert.equal(configuredOfflineBody.siyuan.connected, false);
    assert.equal(configuredOfflineBody.siyuan.label, '思源离线');
    delete process.env.SIYUAN_BASE_URL;

    // Snapshot directory with .json/.sqlite files
    const snapDir = makeTempDir('wb-health-snap-');
    tempDirs.push(snapDir);
    writeFileSync(join(snapDir, 'snapshot-1.json'), '{}');
    writeFileSync(join(snapDir, 'snapshot-2.sqlite'), 'db');
    writeFileSync(join(snapDir, 'ignore.txt'), 'ignored');
    process.env.WB_SNAPSHOT_DIR = snapDir;
    const snapRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const snapBody = (await snapRes.json()) as {
      snapshot: { enabled: boolean; count: number; lastAt: string | null; label: string };
    };
    assert.equal(snapBody.snapshot.enabled, true);
    assert.equal(snapBody.snapshot.count, 2);
    assert.ok(snapBody.snapshot.lastAt);
    assert.match(snapBody.snapshot.label, /^快照 2 份（\d{2}:\d{2}）$/);

    // Empty snapshot directory -> pending first generation
    const emptyDir = makeTempDir('wb-health-empty-');
    tempDirs.push(emptyDir);
    process.env.WB_SNAPSHOT_DIR = emptyDir;
    const emptyRes = await app.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(tok.plainToken),
    });
    const emptyBody = (await emptyRes.json()) as {
      snapshot: { enabled: boolean; count: number; lastAt: string | null; label: string };
    };
    assert.deepEqual(emptyBody.snapshot, {
      enabled: true,
      count: 0,
      lastAt: null,
      label: '快照待首次生成',
    });
    delete process.env.WB_SNAPSHOT_DIR;
  } finally {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    db.close();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  }

  // File-backed SQLite DB reports truthful local persistence state
  const dbDir = makeTempDir('wb-health-db-');
  const fileDb = openDatabase(join(dbDir, 'v3.sqlite'), { initSchema: true });
  try {
    const fileUser = createUser(fileDb, {
      username: 'health-file-user',
      password: 'HealthFile123!',
      role: 'member',
    });
    const fileTok = createUserApiToken(fileDb, {
      userId: fileUser.id,
      name: 'health-file-full',
      scopes: ['full'],
      allowDirectWrite: true,
    });
    const { app: fileApp } = createApiApp({ db: fileDb });
    await postAction(fileApp, fileTok.plainToken, 'task.create', { title: '落库任务' });
    const res = await fileApp.request('http://127.0.0.1/api/workspace/health-meta', {
      headers: authHeaders(fileTok.plainToken),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      snapshot: { enabled: boolean; count: number; lastAt: string | null; label: string };
    };
    assert.equal(body.snapshot.enabled, true);
    assert.equal(body.snapshot.label, '本地实时落库');
    assert.ok(body.snapshot.count >= 1);
    assert.ok(body.snapshot.lastAt);
  } finally {
    fileDb.close();
    rmSync(dbDir, { recursive: true, force: true });
  }
});

test('Wave1 WP1.5: POST /api/workspace/sync-ical invalid input returns 400 without BEGIN:VCALENDAR jargon', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const user = createUser(db, { username: 'ics-user', password: 'IcsUser123!', role: 'member' });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'ics-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app } = createApiApp({ db });

  try {
    for (const icalText of ['这不是日历内容', '']) {
      const res = await app.request('http://127.0.0.1/api/workspace/sync-ical', {
        method: 'POST',
        headers: authHeaders(tok.plainToken),
        body: JSON.stringify({ icalText }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; code: string; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'validation_error');
      assert.equal(
        body.error,
        '请粘贴有效的 .ics 日历内容（可从系统日历、Outlook 或飞书日历导出）'
      );
      assert.equal(body.error.includes('BEGIN:VCALENDAR'), false);
    }
  } finally {
    db.close();
  }
});
