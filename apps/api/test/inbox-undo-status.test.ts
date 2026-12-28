import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultAiPolicyForRole,
  defaultModuleFlagsForRole,
  type Actor,
} from '@workbench/shared';
import { openDatabase } from '../src/db/client.js';
import { createActionEngine } from '../src/actions/engine.js';
import { SseHub } from '../src/sse/hub.js';
import {
  listInboxSuggestions,
  mapInboxSuggestionRow,
  type DbInboxSuggestionRow,
} from '../src/routes/workspace-shared.js';

type Data = Record<string, unknown>;

function fixture(t: test.TestContext) {
  const db = openDatabase(':memory:', { initSchema: true });
  t.after(() => db.close());
  const engine = createActionEngine(db, new SseHub());
  const actor: Actor = {
    userId: 'u',
    username: 'u',
    displayName: '测试',
    role: 'super_admin',
    status: 'active',
    authType: 'session',
    moduleFlags: defaultModuleFlagsForRole('super_admin'),
    aiPolicy: defaultAiPolicyForRole('super_admin'),
    allowDirectWrite: false,
    tenantId: 'default',
  };
  db.prepare(
    `INSERT INTO users(id, username, display_name, password_hash, role, status, module_flags_json, ai_policy_json, created_at, updated_at)
     VALUES(?, ?, ?, 'hash', 'super_admin', 'active', '{}', '{}', '', '')`
  ).run('u', 'u', '测试');
  const run = (actionName: string, payload: Data, dryRun = false) =>
    engine.execute({ actor, actionName, payload, ...(dryRun ? { dryRun: true } : {}) });
  const propose = (id: string, targetAction: string, payload: Data) =>
    run('inbox.propose', {
      id,
      projectId: null,
      targetAction,
      payload,
      source: {},
      summaryZh: '',
    });
  const confirm = (id: string) => run('inbox.confirm', { id });
  const undo = (batchId: string, dryRun = false) =>
    run('inbox.undo', { batchId }, dryRun);
  const suggestion = (id: string) =>
    db
      .prepare('SELECT * FROM inbox_suggestions WHERE id = ?')
      .get(id) as unknown as DbInboxSuggestionRow;
  const batch = (id: string) =>
    db.prepare('SELECT * FROM change_batches WHERE id = ?').get(id) as {
      id: string;
      action_name: string;
      undone: number;
      created_at: string;
    };
  const task = (id: string) =>
    db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Data | undefined;
  return { db, run, propose, confirm, undo, suggestion, batch, task };
}

test('inbox.propose → inbox.confirm → inbox.undo 回写来源建议 undone 并回滚实体，公开查询不泄露 changeBatchId', (t) => {
  const f = fixture(t);
  f.run('task.create', { id: 'a', title: '原任务', note: '原备注' });
  f.propose('ibx-1', 'task.update', { id: 'a', note: '建议备注' });
  const confirmed = f.confirm('ibx-1');
  const batchId = confirmed.batchId as string;
  assert.ok(batchId);
  assert.equal(f.task('a')?.note, '建议备注');

  // Internal binding is stored in raw source_json in SQLite.
  const rawSource = JSON.parse(f.suggestion('ibx-1').source_json) as Record<string, unknown>;
  assert.equal(rawSource.changeBatchId, batchId);

  // Confirm response and public inbox listings stay sanitized (no changeBatchId leak).
  const confirmedSuggestion = confirmed.data.suggestion as Record<string, unknown>;
  assert.equal(String(confirmedSuggestion.source_json ?? '').includes('changeBatchId'), false);
  const publicRow = mapInboxSuggestionRow(f.suggestion('ibx-1'));
  assert.equal('changeBatchId' in publicRow.source, false);
  const confirmedListed = listInboxSuggestions(f.db, 'u', 'confirmed');
  assert.equal(confirmedListed.length, 1);
  assert.equal('changeBatchId' in confirmedListed[0]!.source, false);

  const undone = f.undo(batchId);
  assert.equal(undone.ok, true);
  assert.equal(f.suggestion('ibx-1').status, 'undone');
  assert.equal(f.task('a')?.note, '原备注');
  assert.equal(f.batch(batchId).undone, 1);

  const undoneListed = listInboxSuggestions(f.db, 'u', 'undone');
  assert.equal(undoneListed.length, 1);
  assert.equal(undoneListed[0]!.status, 'undone');
  assert.equal('changeBatchId' in undoneListed[0]!.source, false);
});

test('inbox.undo 使用 dryRun:true 返回成功但回滚事务，建议保持 confirmed 且批次未标记 undone', (t) => {
  const f = fixture(t);
  f.run('task.create', { id: 'a', title: '任务', note: '原备注' });
  f.propose('ibx-1', 'task.update', { id: 'a', note: '新备注' });
  const confirmed = f.confirm('ibx-1');
  const batchId = confirmed.batchId as string;
  assert.ok(batchId);

  const preview = f.undo(batchId, true);
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(f.suggestion('ibx-1').status, 'confirmed');
  assert.equal(f.batch(batchId).undone, 0);
  assert.equal(f.task('a')?.note, '新备注');
});

test('连续确认 A/B 后按倒序先撤销 B 再撤销 A，仅对应建议依次变为 undone', (t) => {
  const f = fixture(t);
  f.run('task.create', { id: 'a', title: 'A', note: 'A0' });
  f.run('task.create', { id: 'b', title: 'B', note: 'B0' });
  f.propose('ibx-a', 'task.update', { id: 'a', note: 'A1' });
  f.propose('ibx-b', 'task.update', { id: 'b', note: 'B1' });
  const batchA = f.confirm('ibx-a').batchId as string;
  const batchB = f.confirm('ibx-b').batchId as string;
  assert.ok(batchA && batchB && batchA !== batchB);

  f.undo(batchB);
  assert.equal(f.suggestion('ibx-b').status, 'undone');
  assert.equal(f.suggestion('ibx-a').status, 'confirmed');
  assert.equal(f.task('b')?.note, 'B0');
  assert.equal(f.task('a')?.note, 'A1');

  f.undo(batchA);
  assert.equal(f.suggestion('ibx-a').status, 'undone');
  assert.equal(f.task('a')?.note, 'A0');
});

test('历史遗留兼容：无 changeBatchId 且 updated_at 等于 batch.created_at 的 confirmed 建议精准回写 undone', (t) => {
  const f = fixture(t);
  f.run('task.create', { id: 'a', title: '任务', note: '原备注' });
  f.propose('ibx-legacy', 'task.update', { id: 'a', note: '遗留备注' });
  const batchId = f.confirm('ibx-legacy').batchId as string;
  const confirmedBatch = f.batch(batchId);
  assert.equal(f.suggestion('ibx-legacy').updated_at, confirmedBatch.created_at);

  // Simulate a suggestion confirmed before changeBatchId binding was introduced.
  f.db
    .prepare('UPDATE inbox_suggestions SET source_json = ? WHERE id = ?')
    .run(JSON.stringify({ baseline: {}, before: {}, manualEdit: false }), 'ibx-legacy');
  const stripped = JSON.parse(f.suggestion('ibx-legacy').source_json) as Record<string, unknown>;
  assert.equal(stripped.changeBatchId, undefined);

  f.undo(batchId);
  assert.equal(f.batch(batchId).undone, 1);
  assert.equal(f.suggestion('ibx-legacy').status, 'undone');
  assert.equal(f.task('a')?.note, '原备注');
});

test('非 inbox.confirm 的直接操作撤销不会误改其他 confirmed 建议', (t) => {
  const f = fixture(t);
  f.run('task.create', { id: 'a', title: '任务', note: '原备注' });
  f.propose('ibx-1', 'task.update', { id: 'a', note: '已确认建议' });
  f.confirm('ibx-1');
  assert.equal(f.suggestion('ibx-1').status, 'confirmed');

  const direct = f.run('task.create', { id: 'direct', title: '直接创建' });
  const directBatchId = direct.batchId as string;
  assert.ok(directBatchId);
  assert.equal(f.batch(directBatchId).action_name, 'task.create');

  f.undo(directBatchId);
  assert.equal(f.batch(directBatchId).undone, 1);
  assert.equal(f.task('direct'), undefined);
  assert.equal(f.suggestion('ibx-1').status, 'confirmed');
  assert.equal(f.task('a')?.note, '已确认建议');
});
