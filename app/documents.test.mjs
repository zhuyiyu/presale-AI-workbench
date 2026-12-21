import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Documents } from './documents.mjs';

function setup() {
  const db = new DatabaseSync(':memory:');
  return { db, docs: new Documents(db) };
}

test('get returns empty document when no record exists', () => {
  const { docs } = setup();
  assert.deepEqual(docs.get('p1', 't1'), { version: 0, markdown: '' });
  assert.deepEqual(docs.get('p1', ''), { version: 0, markdown: '' });
});

test('save persists versions and returns the saved content', () => {
  const { docs } = setup();
  assert.deepEqual(docs.save('p1', 't1', '# Draft', 0), {
    version: 1,
    markdown: '# Draft',
  });
  assert.deepEqual(docs.save('p1', 't1', '# Final', 1), {
    version: 2,
    markdown: '# Final',
  });
  assert.deepEqual(docs.get('p1', 't1'), { version: 2, markdown: '# Final' });
});

test('stale writes fail with status 409 and leave data unchanged', () => {
  const { docs } = setup();
  docs.save('p1', 't1', 'one', 0);
  const first = docs.save('p1', 't1', 'two', 1);
  assert.equal(first.version, 2);
  assert.throws(
    () => docs.save('p1', 't1', 'stale', 1),
    error => error.status === 409
  );
  assert.deepEqual(docs.get('p1', 't1'), { version: 2, markdown: 'two' });
  assert.equal(docs.history('p1', 't1').length, 2);
});

test('empty taskId stores a project-level document separate from task documents', () => {
  const { docs } = setup();
  docs.save('p1', '', 'project doc', 0);
  docs.save('p1', 't1', 'task doc', 0);
  assert.deepEqual(docs.get('p1', ''), { version: 1, markdown: 'project doc' });
  assert.deepEqual(docs.get('p1', 't1'), { version: 1, markdown: 'task doc' });
});

test('history returns newest version first', () => {
  const { docs } = setup();
  docs.save('p1', 't1', 'v1', 0);
  docs.save('p1', 't1', 'v2', 1);
  docs.save('p1', 't1', 'v3', 2);
  assert.deepEqual(docs.history('p1', 't1'), [
    { version: 3, markdown: 'v3' },
    { version: 2, markdown: 'v2' },
    { version: 1, markdown: 'v1' },
  ]);
  assert.deepEqual(docs.history('p1', 'missing'), []);
});

test('documents are isolated across projects', () => {
  const { docs } = setup();
  docs.save('p1', 't1', 'alpha', 0);
  docs.save('p2', 't1', 'beta', 0);
  assert.deepEqual(docs.get('p1', 't1'), { version: 1, markdown: 'alpha' });
  assert.deepEqual(docs.get('p2', 't1'), { version: 1, markdown: 'beta' });
  docs.save('p2', 't1', 'beta 2', 1);
  assert.deepEqual(docs.get('p1', 't1'), { version: 1, markdown: 'alpha' });
  assert.deepEqual(docs.history('p1', 't1'), [
    { version: 1, markdown: 'alpha' },
  ]);
});

test('versions persist across Documents instances sharing a database', () => {
  const { db, docs } = setup();
  docs.save('p1', 't1', 'persisted', 0);
  const second = new Documents(db);
  assert.deepEqual(second.get('p1', 't1'), {
    version: 1,
    markdown: 'persisted',
  });
});
