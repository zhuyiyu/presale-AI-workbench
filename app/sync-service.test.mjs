import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSyncServer } from './sync-service.mjs';

let directory;
let server;
let base;
async function request(path, options) {
  const response = await fetch(base + path, options);
  return { status: response.status, body: await response.json() };
}
async function operation(value) {
  return request('/api/sync/ops', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
}

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'workbench-sync-'));
  server = createSyncServer({ database: join(directory, 'sync.sqlite') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  rmSync(directory, { recursive: true, force: true });
});

test('status starts at authoritative revision zero', async () => {
  const result = await request('/api/sync/status');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, revision: 0, nextProjectNumber: 1, operationCount: 0 });
});

test('projects receive consecutive server-assigned numbers and operations are idempotent', async () => {
  const first = await operation({ opId: 'op-project-1', operation: 'create', entityType: 'projects', entityId: 'project-1', patch: { name: 'Korea rollout', num: 999 } });
  assert.equal(first.status, 400, 'clients cannot choose project numbers');
  const created = await operation({ opId: 'op-project-2', operation: 'create', entityType: 'projects', entityId: 'project-1', patch: { name: 'Korea rollout', status: 'active' } });
  assert.equal(created.body.entity.num, 1);
  assert.equal(created.body.revision, 1);
  const repeated = await operation({ opId: 'op-project-2', operation: 'create', entityType: 'projects', entityId: 'project-1', patch: { name: 'changed' } });
  assert.equal(repeated.body.idempotent, true);
  assert.equal(repeated.body.entity.name, 'Korea rollout');
  const second = await operation({ opId: 'op-project-3', operation: 'create', entityType: 'projects', entityId: 'project-2', patch: { name: 'Second' } });
  assert.equal(second.body.entity.num, 2);
});

test('patches have per-field semantics and preserve unpatched values', async () => {
  const patched = await operation({ opId: 'op-project-patch', operation: 'patch', entityType: 'projects', entityId: 'project-1', patch: { stage: 'Design complete' } });
  assert.equal(patched.body.entity.name, 'Korea rollout');
  assert.equal(patched.body.entity.status, 'active');
  assert.equal(patched.body.entity.stage, 'Design complete');
  assert.equal(patched.body.revision, 3);
});

test('delete wins over later updates and persists an authoritative tombstone', async () => {
  const deleted = await operation({ opId: 'op-project-delete', operation: 'delete', entityType: 'projects', entityId: 'project-1' });
  assert.equal(deleted.body.deleted, true);
  assert.equal(deleted.body.revision, 4);
  const stalePatch = await operation({ opId: 'op-project-after-delete', operation: 'patch', entityType: 'projects', entityId: 'project-1', patch: { name: 'resurrected' } });
  assert.equal(stalePatch.body.reason, 'delete_wins');
  assert.equal(stalePatch.body.revision, 4);
  const staleCreate = await operation({ opId: 'op-project-recreate', operation: 'create', entityType: 'projects', entityId: 'project-1', patch: { name: 'resurrected' } });
  assert.equal(staleCreate.body.reason, 'delete_wins');
  const boot = await request('/api/sync/bootstrap');
  assert.equal(boot.body.revision, 4, 'rejected stale operations do not advance the server revision');
  assert.equal(boot.body.entities.projects.some(project => project.id === 'project-1'), false);
  assert.equal(boot.body.tombstones.projects['project-1'], 4);
});

test('change feed is ordered by server revision and input is validated', async () => {
  const changes = await request('/api/sync/changes?since=0&limit=2');
  assert.equal(changes.body.operations.length, 2);
  assert.deepEqual(changes.body.operations.map(item => item.revision), [1, 2]);
  assert.equal(changes.body.hasMore, true);
  const afterDelete = await request('/api/sync/changes?since=4');
  assert.equal(afterDelete.body.operations.length, 0, 'non-mutating rejected operations do not break revision cursoring');
  assert.equal(afterDelete.body.hasMore, false);
  const invalid = await operation({ opId: 'op-invalid', operation: 'patch', entityType: 'tasks', entityId: 'task-1', patch: { unknown: 'no' } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'invalid_request');
});

test('dashboard outbox adapter accepts batched legacy operations and returns canonical changes', async () => {
  const response = await request('/sync', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      deviceId: 'browser-a', clientSeq: 2, baseRevision: 4,
      operations: [
        { id: 'browser-a:1', seq: 1, type: 'task.upsert', payload: { entity: { id: 'task-browser-1', title: 'from offline outbox', prio: 2, done: false } } },
        { id: 'browser-a:2', seq: 2, type: 'note.upsert', payload: { entity: { id: 'note-browser-1', text: 'from offline outbox', tags: ['sync'] } } }
      ]
    })
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.ackClientSeq, 2);
  assert.equal(response.body.revision, 6);
  assert.equal(response.body.ops.some(op => op.type === 'task.upsert' && op.payload.entity.id === 'task-browser-1'), true);
  const replay = await request('/sync', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      deviceId: 'browser-a', clientSeq: 2, baseRevision: 4,
      operations: [{ id: 'browser-a:1', seq: 1, type: 'task.upsert', payload: { entity: { id: 'task-browser-1', title: 'changed retry' } } }]
    })
  });
  assert.equal(replay.body.revision, 6, 'replaying an operation does not advance authority');
});

test('completed tasks retain doneAt through the legacy dashboard adapter', async () => {
  const doneAt = '2026-09-21T09:30:00.000Z';
  const response = await request('/sync', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      deviceId: 'browser-completion', clientSeq: 1, baseRevision: 0,
      operations: [{
        id: 'browser-completion:1', seq: 1, type: 'task.upsert',
        payload: { entity: { id: 'task-completed-1', title: 'retain completion time', prio: 1, done: true, doneAt } }
      }]
    })
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.ops.find(op => op.type === 'task.upsert' && op.payload.entity.id === 'task-completed-1').payload.entity.doneAt, doneAt);
  const snapshot = await request('/api/sync/bootstrap');
  assert.equal(snapshot.body.entities.tasks.find(task => task.id === 'task-completed-1').doneAt, doneAt);
});
