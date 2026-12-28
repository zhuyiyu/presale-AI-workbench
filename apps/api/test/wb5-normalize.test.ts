import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSuggestion } from '../src/actions/suggestion-normalizer.js';
import { migrateV2ToV3 } from '../src/db/migrate-v2-to-v3.js';
import { createActionEngine } from '../src/actions/engine.js';
import { openDatabase } from '../src/db/client.js';
import { SseHub } from '../src/sse/hub.js';
import { defaultAiPolicyForRole, defaultModuleFlagsForRole, type Actor } from '@workbench/shared';

function norm(actionName: string, payload: Record<string, unknown>, options = {}) {
  const result = normalizeSuggestion({ actionName, payload, ...options });
  assert.ok(result.ok, JSON.stringify(result));
  return result;
}

test('AI title preserves qualifiers and long original notes; editing refreshes summary', () => {
  const title = '执行 Kubernetes 升级（仅限测试环境）';
  const note = '  原文\n'.repeat(1001);
  assert.deepEqual(norm('create_task', { title, note }).payload, { title, note });
  const edited = '核对项目递交方式（提前一天核对门禁）';
  assert.deepEqual(norm('update_task', { id: 'A', title: edited }).payload, { id: 'A', title: edited });
  const result = norm('task.create', { title: edited }, { manualEdit: true, summaryZh: '旧标题' });
  assert.equal(result.payload.title, edited);
  assert.match(result.summaryZh, /核对项目/);
  assert.equal(normalizeSuggestion({ actionName: 'task.create', payload: { title: '字'.repeat(401) } }).ok, false);
});

test('legacy waiting flags take precedence and clear obsolete waiting targets', () => {
  assert.equal(norm('create_task', { title: '事项', status: 'todo', waiting: true }).payload.status, 'waiting');
  assert.deepEqual(norm('update_task', { taskId: 'A', waiting: false }).payload, { id: 'A', status: 'todo', waitingFor: '' });
});

test('TOP3 replacement is authoritative, dated and idempotent', () => {
  const options = { suggestionYmd: '2026-01-02', todayYmd: '2026-12-26' };
  const result = norm('top3', { id: 'A', taskIds: ['C'] }, options);
  assert.deepEqual(result.payload, { id: 'C', pinned: true, date: '2026-01-02' });
  assert.deepEqual(norm(result.actionName, result.payload).payload, result.payload);
  assert.equal(normalizeSuggestion({ actionName: 'top3', payload: { id: 'A', taskIds: [] }, ...options }).ok, false);
});

test('scalar TOP3 override replaces a stored list and clearing is never a fallback', () => {
  const payload = { id: 'A', taskIds: ['A', 'B'], date: '2026-12-01' };
  const edited = norm('task.set_top3', payload, { payloadOverride: { id: 'C' } });
  assert.deepEqual(edited.payload, { id: 'C', pinned: true, date: '2026-12-01' });
  for (const payloadOverride of [{ id: '' }, { taskIds: null }, { taskIds: [] }]) {
    assert.equal(normalizeSuggestion({ actionName: 'top3', payload, payloadOverride }).ok, false);
  }
});

test('AI refinement preserves nested qualifiers, body and technical details across repeated normalization', () => {
  const title = '复核项目实施方案（仅限测试环境）（补充说明已发送）';
  const note = '正文'.repeat(2002);
  const first = norm('create_task', { title, note });
  assert.equal(first.payload.title, '复核项目实施方案（仅限测试环境）');
  assert.equal(first.payload.note, note + '；补充说明已发送');
  assert.deepEqual(norm(first.actionName, first.payload).payload, first.payload);
  const technical = '核对技术说明文件（安排 TLS 1.3 验证）';
  assert.equal(norm('create_task', { title: technical }).payload.title, technical);
  assert.equal(norm('create_note', { text: '  原文\n' }).payload.content, '  原文\n');
});

test('reject impossible calendar, duration and time values', () => {
  for (const fields of [{ due: '2026-02-29' }, { due: 'bad' }, { scheduledStart: '09:30x' },
    { scheduledStart: '12:00', scheduledEnd: '11:00' }, { estimatedMinutes: 1441 }, { estimatedMinutes: 0.5 }]) {
    assert.equal(normalizeSuggestion({ actionName: 'create_task', payload: { title: '任务', ...fields } }).ok, false);
  }
});

test('unsupported project fields and invalid schedules cannot vanish during conversion', () => {
  for (const [actionName, payload] of [
    ['create_project', { name: '项目', bidDue: '2026-01-01' }],
    ['project_progress', { projectId: 'P', progress: '进展', status: '无效' }],
    ['create_task', { title: '任务', due: 'bad', dueDate: '2026-01-01' }],
    ['create_task', { title: '任务', scheduledStart: '09:00' }],
    ['create_event', { title: '会议', date: '2026-02-29' }],
    ['create_event', { title: '会议', date: '2026-01-01', start: '09:00', end: '08:00' }],
  ] as const) assert.equal(normalizeSuggestion({ actionName, payload }).ok, false, actionName);
});

test('progress maps supported fields together or refuses the whole action', () => {
  const payload = { projectId: 'P', status: 'paused', priority: '高', progress: '暂停', baseVersion: 3 };
  const result = norm('project_progress', payload);
  assert.equal(result.actionName, 'project.update');
  assert.deepEqual(result.payload, { id: 'P', status: 'paused', priority: '高', progressSummary: '暂停', baseVersion: 3 });
  for (const extra of [{ waiting: false }, { bidDue: '2026-01-01' }, { completeTaskIds: ['A'] }]) {
    assert.equal(normalizeSuggestion({ actionName: 'project_progress', payload: { ...payload, ...extra } }).ok, false);
  }
});

test('synthetic migration preserves evidence and order; stored legacy creates confirm without project', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb5-'));
  try {
    const sourceDbPath = join(dir, 'src.db');
    const targetDbPath = join(dir, 'dst.db');
    const src = new DatabaseSync(sourceDbPath);
    src.exec('CREATE TABLE app_state(id INTEGER PRIMARY KEY, data TEXT)');
    const inbox = ['decompose_tasks', 'weekly_report'].map((type, index) => ({
      id: `old${index}`, type, source: { messageId: 'old' }, roundId: 'old', scopeProjectId: 'P',
      baseProject: { fields: { stage: '准备' } }, before: { stage: '准备' }, changes: ['阶段'], payload: { text: '原文' },
    }));
    src.prepare('INSERT INTO app_state VALUES(1, ?)').run(JSON.stringify({ inbox }));
    src.close();
    for (let i = 0; i < 2; i++) migrateV2ToV3({ sourceDbPath, targetDbPath });
    const db = openDatabase(targetDbPath, { initSchema: true });
    try {
      const rows = db.prepare('SELECT * FROM inbox_suggestions ORDER BY id').all();
      assert.equal(rows.length, 2);
      rows.forEach((row, i) => {
        const source = JSON.parse(String(row.source_json));
        assert.deepEqual(source.legacyItem, inbox[i]);
        assert.equal(source.legacyIndex, i);
        assert.equal(source.roundId, 'old');
        assert.match(String(row.summary_zh), /失效.*重新/);
      });
      const actor: Actor = { userId: String(rows[0]!.user_id), username: 'admin', displayName: 'Admin', role: 'super_admin',
        status: 'active', moduleFlags: defaultModuleFlagsForRole('super_admin'), aiPolicy: defaultAiPolicyForRole('super_admin'),
        authType: 'session', allowDirectWrite: false, tenantId: 'default' };
      const engine = createActionEngine(db, new SseHub());
      const confirm = (id: string) => engine.execute({ actionName: 'inbox.confirm', actor, payload: { id } });
      assert.throws(() => confirm('old0'), /失效/);
      for (const [name, payload] of Object.entries({ create_task: { title: '任务' }, create_note: { text: '记录' },
        create_event: { title: '会议', date: '2026-01-02' } })) {
        db.prepare(`INSERT INTO inbox_suggestions(id,user_id,action_name,status,source_json,payload_json,summary_zh,created_at,updated_at)
          VALUES(?,?,?,'pending','{}',?,'','2026-01-02','2026-01-02')`).run(name, actor.userId, name, JSON.stringify({ ...payload, projectId: '' }));
        assert.equal(confirm(name).ok, true);
      }
      for (const table of ['tasks', 'notes', 'events']) assert.equal(db.prepare(`SELECT project_id FROM ${table}`).get()?.project_id, null);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
