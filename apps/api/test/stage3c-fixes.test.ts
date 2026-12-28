import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiApp } from '../src/app.js';
import { RelayBridge } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { nowIso, openDatabase } from '../src/db/client.js';

function bearer(token: string): Record<string, string> {
  return { 'content-type': 'application/json', authorization: `Bearer ${token}` };
}

test('Stage 3C P1-3: orphan queued/running ai_jobs are reaped on startup and never cause 409 deadlock', async () => {
  const db = openDatabase(':memory:');
  const user = createUser(db, {
    username: 'orphan-tester',
    password: 'password-1234',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'full',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  // Simulate an orphan running job persisted before a process restart.
  const ts = nowIso();
  db.prepare(
    `INSERT INTO ai_jobs (
       id, user_id, scope_id, kind, status, stage, detail, round,
       result_json, error_code, error_message, cancel_requested,
       last_heartbeat_at, started_at, updated_at, finished_at
     ) VALUES (?, ?, 'global', 'chat', 'running', 'thinking', 'old', 1, NULL, '', '', 0, ?, ?, ?, NULL)`
  ).run('job_orphan_startup', user.id, Date.now() - 10_000, ts, ts);

  const bridge = new RelayBridge();
  await bridge.take(0);

  const { app } = createApiApp({ db, relayBridge: bridge });

  // Startup reaper must have transitioned the orphan row to failed.
  const afterInit = db
    .prepare('SELECT status, error_code, error_message FROM ai_jobs WHERE id = ?')
    .get('job_orphan_startup') as { status: string; error_code: string; error_message: string };
  assert.equal(afterInit.status, 'failed');
  assert.equal(afterInit.error_code, 'heartbeat_timeout');
  assert.match(afterInit.error_message, /重启/);

  // Simulate a second orphan row inserted dynamically without an in-memory runtime handle.
  db.prepare(
    `INSERT INTO ai_jobs (
       id, user_id, scope_id, kind, status, stage, detail, round,
       result_json, error_code, error_message, cancel_requested,
       last_heartbeat_at, started_at, updated_at, finished_at
     ) VALUES (?, ?, 'global', 'chat', 'queued', 'queued', 'orphan2', 1, NULL, '', '', 0, ?, ?, ?, NULL)`
  ).run('job_orphan_runtime', user.id, Date.now() - 5_000, ts, ts);

  const res = await app.request('/api/ai/jobs', {
    method: 'POST',
    headers: bearer(tok.plainToken),
    body: JSON.stringify({ scopeId: 'global', message: 'hello after restart' }),
  });
  assert.equal(res.status, 202, 'cold-memory orphan job must not trigger 409 job_already_running');
  const body = (await res.json()) as { ok: boolean; jobId?: string };
  assert.equal(body.ok, true);

  const afterRuntime = db
    .prepare('SELECT status, error_code FROM ai_jobs WHERE id = ?')
    .get('job_orphan_runtime') as { status: string; error_code: string };
  assert.equal(afterRuntime.status, 'failed');
  assert.equal(afterRuntime.error_code, 'heartbeat_timeout');

  // Cancel newly spawned job so test exits cleanly.
  if (body.jobId) {
    await app.request(`/api/ai/jobs/${encodeURIComponent(body.jobId)}/cancel`, {
      method: 'POST',
      headers: bearer(tok.plainToken),
      body: '{}',
    });
  }
  bridge.close();
  db.close();
});

test('Stage 3E P2-A2: invalid/legacy/baseline-drifted pending rows do not block top3-fill generation or falsely report existing_pending', async () => {
  const db = openDatabase(':memory:');
  const user = createUser(db, {
    username: 'count-tester',
    password: 'password-1234',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: user.id,
    name: 'full',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const ts = nowIso();
  const today = ts.slice(0, 10);

  // Create a real candidate task so top3-fill has an actionable target.
  db.prepare(
    `INSERT INTO tasks (id, owner_id, project_id, title, status, priority, due_date, created_at, updated_at, version)
     VALUES ('tsk_real_cand', ?, NULL, '可补位真实候选任务', 'todo', '高', ?, ?, ?, 1)`
  ).run(user.id, today, ts, ts);

  // Insert one legacy, one invalid, and one baseline-drifted pending task.set_top3 suggestion for the real task.
  db.prepare(
    `INSERT INTO inbox_suggestions (id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at)
     VALUES (?, ?, NULL, 'task.set_top3', 'pending', ?, ?, 'legacy', ?, ?)`
  ).run(
    'ibx_legacy_top3',
    user.id,
    JSON.stringify({ via: 'top3_fill', legacyV2: true, legacyIndex: 0 }),
    JSON.stringify({ id: 'tsk_real_cand', taskIds: ['tsk_real_cand'], date: today, pinned: true }),
    ts,
    ts
  );
  db.prepare(
    `INSERT INTO inbox_suggestions (id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at)
     VALUES (?, ?, NULL, 'task.set_top3', 'pending', ?, ?, 'invalid', ?, ?)`
  ).run(
    'ibx_invalid_top3',
    user.id,
    JSON.stringify({ via: 'top3_fill', invalidReasonZh: '目标任务已不存在' }),
    JSON.stringify({ id: 'tsk_real_cand', taskIds: ['tsk_real_cand'], date: today, pinned: true }),
    ts,
    ts
  );
  db.prepare(
    `INSERT INTO inbox_suggestions (id, user_id, project_id, action_name, status, source_json, payload_json, summary_zh, created_at, updated_at)
     VALUES (?, ?, NULL, 'task.set_top3', 'pending', ?, ?, 'drifted', ?, ?)`
  ).run(
    'ibx_drifted_top3',
    user.id,
    JSON.stringify({
      via: 'top3_fill',
      baseline: { 'task:tsk_real_cand': 'stale_hash_after_status_change' },
    }),
    JSON.stringify({ id: 'tsk_real_cand', taskIds: ['tsk_real_cand'], date: today, pinned: true }),
    ts,
    ts
  );

  const bridge = new RelayBridge();
  const { app } = createApiApp({ db, relayBridge: bridge });

  const res = await app.request('/api/ai/top3-fill', {
    method: 'POST',
    headers: bearer(tok.plainToken),
    body: JSON.stringify({ date: today }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    statusReason: string;
    createdCount: number;
    existingPendingCount: number;
    summaryZh: string;
  };
  assert.equal(body.existingPendingCount, 0);
  assert.equal(body.statusReason, 'created', 'stale/invalid/legacy rows must not block generating fresh top3-fill proposal');
  assert.equal(body.createdCount, 1);

  bridge.close();
  db.close();
});
