import {tmpdir} from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { syncOnce, parseICal } from './connectors.mjs';

// ---------------------------------------------------------------------------
// Local test harness + explicit fakes. These are contract test doubles only;
// they never open network connections and are not proof of a live integration.
// ---------------------------------------------------------------------------

function createDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS document_versions (
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      markdown TEXT NOT NULL,
      PRIMARY KEY (project_id, task_id, version)
    );
  `);
  db.prepare('INSERT OR IGNORE INTO app_state (id, revision, data) VALUES (1, 0, ?)')
    .run(JSON.stringify({ revision: 0, projects: [], tasks: [], notes: [], events: [], inbox: [], settings: {} }));
  return db;
}

function seedState(db, partial = {}) {
  const state = {
    revision: 0,
    projects: [],
    tasks: [],
    notes: [],
    events: [],
    inbox: [],
    settings: {},
    ...partial,
  };
  const revision = Number.isSafeInteger(state.revision) ? state.revision : 0;
  state.revision = revision;
  db.prepare('UPDATE app_state SET revision = ?, data = ? WHERE id = 1')
    .run(revision, JSON.stringify(state));
}

function readState(db) {
  const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
  const state = JSON.parse(row.data);
  state.revision = Number(row.revision);
  return state;
}

// Simulates another request saving the workbench state (used by concurrent
// write tests and local edit setup).
function mutateStateDirect(db, mutator) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
    const state = JSON.parse(row.data);
    state.revision = Number(row.revision);
    mutator(state);
    const next = Number(row.revision) + 1;
    state.revision = next;
    db.prepare('UPDATE app_state SET revision = ?, data = ? WHERE id = 1').run(next, JSON.stringify(state));
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

function saveLocalDoc(db, projectId, taskId, markdown) {
  const currentRow = db.prepare(
    `SELECT version FROM document_versions
     WHERE project_id = ? AND task_id = ?
     ORDER BY version DESC LIMIT 1`
  ).get(projectId, taskId ?? '');
  const next = currentRow ? Number(currentRow.version) + 1 : 1;
  db.prepare(
    `INSERT INTO document_versions (project_id, task_id, version, markdown)
     VALUES (?, ?, ?, ?)`
  ).run(projectId, taskId ?? '', next, markdown);
  return next;
}

function readLocalDoc(db, projectId, taskId = '') {
  const row = db.prepare(
    `SELECT version, markdown FROM document_versions
     WHERE project_id = ? AND task_id = ?
     ORDER BY version DESC LIMIT 1`
  ).get(projectId, taskId);
  return row ? { version: Number(row.version), markdown: row.markdown } : { version: 0, markdown: '' };
}

function countRows(db, table, where = '', params = []) {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table} ${where}`).get(...params);
  return Number(row.count);
}

function createFakeSiYuan() {
  const docs = new Map();
  const calls = { getDoc: [], createDoc: [], updateDoc: [], listDocs: [] };
  let nextRevision = 1;
  const adapter = {
    docs,
    calls,
    failGet: false,
    failCreate: false,
    failUpdate: false,
    onGetDoc: null,
    async getDoc(id) {
      calls.getDoc.push(id);
      if (this.onGetDoc) await this.onGetDoc(id);
      if (this.failGet) throw new Error('fake siyuan get offline');
      const doc = docs.get(id);
      return doc ? { ...doc } : null;
    },
    async createDoc(input) {
      calls.createDoc.push({ ...input });
      if (this.failCreate) throw new Error('fake siyuan create offline');
      const doc = {
        id: input.id,
        notebookId: input.notebookId,
        path: input.path,
        markdown: input.markdown,
        revision: nextRevision++,
      };
      docs.set(doc.id, doc);
      return { ...doc };
    },
    async updateDoc(id, { markdown, baseRevision }) {
      calls.updateDoc.push({ id, markdown, baseRevision });
      if (this.failUpdate) throw new Error('fake siyuan update offline');
      const doc = docs.get(id);
      if (!doc) throw Object.assign(new Error('not found'), { status: 404 });
      if (doc.revision !== baseRevision) throw Object.assign(new Error('conflict'), { status: 409 });
      doc.markdown = markdown;
      doc.revision = nextRevision++;
      return { ...doc };
    },
    async listDocs({ notebookId, pathPrefix }) {
      calls.listDocs.push({ notebookId, pathPrefix });
      if (this.failGet) throw new Error('fake siyuan list offline');
      return [...docs.values()]
        .filter(doc => doc.notebookId === notebookId && doc.path.startsWith(pathPrefix))
        .map(doc => ({ id: doc.id, path: doc.path, markdown: doc.markdown, revision: doc.revision }));
    },
  };
  return adapter;
}

function createFakeTodoist(initialTasks = [], inbox = []) {
  const tasks = new Map(initialTasks.map(task => [String(task.id), { ...task }]));
  const requests = new Map();
  const calls = { listTasks: 0, listInbox: 0, createTask: [], updateTask: [], completeTask: [] };
  let nextId = 100;
  const adapter = {
    tasks,
    requests,
    calls,
    inbox: inbox.map(item => ({ ...item })),
    offline: false,
    failCreateAfterCommitOnce: false,
    async listTasks() {
      calls.listTasks += 1;
      if (this.offline) throw new Error('fake todoist offline');
      return [...tasks.values()].map(task => ({ ...task }));
    },
    async createTask(task, opts = {}) {
      calls.createTask.push({ task: { ...task }, opts: { ...opts } });
      if (this.offline) throw new Error('fake todoist offline');
      if (opts.requestId && requests.has(opts.requestId)) {
        return { ...tasks.get(requests.get(opts.requestId)) };
      }
      const id = `td-${nextId++}`;
      const created = {
        id,
        projectId: task.projectId,
        title: task.title,
        due: task.due ?? null,
        status: task.status === 'done' ? 'done' : 'todo',
        completedAt: task.completedAt ?? null,
        updatedAt: '2026-12-18T00:00:00.000Z',
      };
      tasks.set(id, created);
      if (opts.requestId) requests.set(opts.requestId, id);
      if (this.failCreateAfterCommitOnce) {
        this.failCreateAfterCommitOnce = false;
        throw new Error('fake todoist response lost');
      }
      return { ...created };
    },
    async updateTask(id, patch, opts = {}) {
      calls.updateTask.push({ id, patch: { ...patch }, opts: { ...opts } });
      if (this.offline) throw new Error('fake todoist offline');
      if (opts.requestId && requests.has(opts.requestId)) {
        return { ...tasks.get(requests.get(opts.requestId)) };
      }
      const task = tasks.get(String(id));
      if (!task) throw new Error('not found');
      if (patch.title !== undefined) task.title = patch.title;
      if (patch.due !== undefined) task.due = patch.due;
      if (patch.status !== undefined) task.status = patch.status;
      if (patch.completedAt !== undefined) task.completedAt = patch.completedAt;
      task.updatedAt = '2026-12-18T01:00:00.000Z';
      if (opts.requestId) requests.set(opts.requestId, String(id));
      return { ...task };
    },
    async completeTask(id, { completedAt } = {}, opts = {}) {
      calls.completeTask.push({ id, completedAt, opts: { ...opts } });
      if (this.offline) throw new Error('fake todoist offline');
      if (opts.requestId && requests.has(opts.requestId)) {
        return { ...tasks.get(requests.get(opts.requestId)) };
      }
      const task = tasks.get(String(id));
      if (!task) throw new Error('not found');
      task.status = 'done';
      task.completedAt = completedAt ?? '2026-12-18T02:00:00.000Z';
      task.updatedAt = '2026-12-18T02:00:00.000Z';
      if (opts.requestId) requests.set(opts.requestId, String(id));
      return { ...task };
    },
    async listInbox() {
      calls.listInbox += 1;
      if (this.offline) throw new Error('fake todoist offline');
      return this.inbox.map(item => ({ ...item }));
    },
  };
  return adapter;
}

function projectFixture() {
  return {
    projects: [{ id: 'p1', name: 'Alpha' }],
    tasks: [
      {
        id: 't1',
        projectId: 'p1',
        title: 'Task one',
        due: '2026-12-20',
        status: 'todo',
        completedAt: null,
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Defaults / safety
// ---------------------------------------------------------------------------

test('defaults: every connector is off and no adapter/credential/network path is touched', async () => {
  const db = createDb();
  seedState(db, { revision: 7, projects: [{ id: 'p1', name: 'Alpha' }] });
  const touched = [];
  const trap = new Proxy({}, {
    get(_target, prop) {
      touched.push(String(prop));
      return () => { throw new Error(`should not call ${String(prop)}`); };
    },
  });
  const result = await syncOnce(db, {
    // Deliberately enabled:false with hostile adapters; nothing must run.
    siyuan: { enabled: false, notebookId: 'nb', adapter: trap },
    todoist: { enabled: false, projectId: 'work', adapter: trap },
    calendar: { enabled: false, adapter: trap },
  });
  assert.equal(result.siyuan.enabled, false);
  assert.equal(result.todoist.enabled, false);
  assert.equal(result.calendar.enabled, false);
  assert.deepEqual(touched, []);
  const state = readState(db);
  assert.equal(state.revision, 7);
  assert.equal(state.projects.length, 1);
  assert.equal(countRows(db, "sqlite_master", "WHERE type = 'table' AND name = 'connector_documents'"), 0);

  const empty = await syncOnce(db, {});
  assert.equal(empty.disabled.length, 3);
});

// ---------------------------------------------------------------------------
// SiYuan contracts
// ---------------------------------------------------------------------------

test('siyuan: one export newline is not a note edit; real changes are pulled', async () => {
  const db=createDb(), adapter=createFakeSiYuan();
  const cfg={siyuan:{enabled:true,notebookId:'nb',rootPath:'/WB',adapter}};
  seedState(db,{notes:[{id:'n1',text:'sample'}]});
  await syncOnce(db,cfg);
  const doc=[...adapter.docs.values()][0];
  doc.markdown+='\n';doc.revision++;
  const before=readState(db);
  const result=await syncOnce(db,cfg);
  assert.equal(result.siyuan.notes.pulled,0);
  assert.deepEqual(readState(db),before);
  doc.markdown='changed\n';doc.revision++;
  assert.equal((await syncOnce(db,cfg)).siyuan.notes.pulled,1);
  assert.equal(readState(db).notes[0].text,'changed\n');
  db.close();
});

test('siyuan: fixed tree + fixed doc ids + project/task docs and notes bidirectional with baseline', async () => {
  const db = createDb();
  seedState(db, {
    ...projectFixture(),
    notes: [{ id: 'n1', text: 'local note', projectId: 'p1' }],
  });
  saveLocalDoc(db, 'p1', '', '# Project Alpha');
  saveLocalDoc(db, 'p1', 't1', '# Task one');

  const adapter = createFakeSiYuan();
  const cfg = {
    siyuan: {
      enabled: true,
      notebookId: 'nb-work',
      rootPath: '/WB',
      adapter,
    },
  };

  const first = await syncOnce(db, cfg);
  assert.equal(first.siyuan.enabled, true);
  assert.equal(first.siyuan.documents.created, 2);
  assert.equal(first.siyuan.notes.created, 1);
  assert.equal(adapter.calls.createDoc.length, 3);

  const createdByPath = new Map(adapter.calls.createDoc.map(call => [call.path, call]));
  assert.ok(createdByPath.has('/WB/projects/p1.md'));
  assert.ok(createdByPath.has('/WB/tasks/p1/t1.md'));
  assert.ok(createdByPath.has('/WB/notes/n1.md'));
  const projectDocId = createdByPath.get('/WB/projects/p1.md').id;
  const taskDocId = createdByPath.get('/WB/tasks/p1/t1.md').id;
  const noteDocId = createdByPath.get('/WB/notes/n1.md').id;
  for (const call of adapter.calls.createDoc) assert.equal(call.notebookId, 'nb-work');
  for (const id of [projectDocId, taskDocId, noteDocId]) assert.match(id, /^[0-9a-f]{22}$/);

  // Baseline rows are fixed and persisted.
  assert.equal(countRows(db, 'connector_documents', "WHERE doc_key = 'project:p1'"), 1);
  assert.equal(countRows(db, 'connector_documents', "WHERE doc_key = 'task:t1'"), 1);
  assert.equal(countRows(db, 'connector_documents', "WHERE doc_key = 'note:n1'"), 1);

  // Re-running with no changes is idempotent and reuses the exact doc ids.
  const second = await syncOnce(db, cfg);
  assert.equal(adapter.calls.createDoc.length, 3);
  assert.equal(adapter.calls.updateDoc.length, 0);
  assert.equal(second.siyuan.documents.created, 0);

  // Remote project doc edit is pulled into local history.
  const remoteProjectDoc = adapter.docs.get(projectDocId);
  remoteProjectDoc.markdown = '# Project Alpha v2';
  remoteProjectDoc.revision += 100;

  // A new note document created inside the dedicated notes tree is adopted,
  // while a document outside the configured tree is ignored.
  adapter.docs.set('remoteNoteDoc000000001', {
    id: 'remoteNoteDoc000000001',
    notebookId: 'nb-work',
    path: '/WB/notes/remote.md',
    markdown: 'remote note body',
    revision: 5,
  });
  adapter.docs.set('outsideDoc00000000001', {
    id: 'outsideDoc00000000001',
    notebookId: 'nb-work',
    path: '/Elsewhere/ignore.md',
    markdown: 'must not be imported',
    revision: 6,
  });

  const third = await syncOnce(db, cfg);
  assert.equal(third.siyuan.documents.pulled, 1);
  assert.equal(third.siyuan.notes.adopted, 1);
  assert.equal(readLocalDoc(db, 'p1', '').markdown, '# Project Alpha v2');
  const stateAfterPull = readState(db);
  assert.ok(stateAfterPull.notes.some(note => note.text === 'remote note body'));
  assert.ok(!stateAfterPull.notes.some(note => note.text === 'must not be imported'));
  const listCall = adapter.calls.listDocs.at(-1);
  assert.deepEqual(listCall, { notebookId: 'nb-work', pathPrefix: '/WB/notes/' });

  // Local note edit pushes back to the same fixed SiYuan doc id.
  mutateStateDirect(db, state => {
    const note = state.notes.find(item => item.id === 'n1');
    note.text = 'local note edited';
  });
  const fourth = await syncOnce(db, cfg);
  assert.equal(fourth.siyuan.notes.pushed, 1);
  const noteUpdates = adapter.calls.updateDoc.filter(call => call.id === noteDocId);
  assert.equal(noteUpdates.length, 1);
  assert.equal(noteUpdates[0].markdown, 'local note edited');
  assert.equal(adapter.docs.get(noteDocId).markdown, 'local note edited');

  // Local task doc edit pushes through the same fixed task doc id.
  saveLocalDoc(db, 'p1', 't1', '# Task one edited');
  const fifth = await syncOnce(db, cfg);
  assert.equal(fifth.siyuan.documents.pushed, 1);
  const taskUpdates = adapter.calls.updateDoc.filter(call => call.id === taskDocId);
  assert.equal(taskUpdates.length, 1);
  assert.equal(taskUpdates[0].markdown, '# Task one edited');

  // Final no-op sync remains idempotent.
  const before = adapter.calls.updateDoc.length;
  await syncOnce(db, cfg);
  assert.equal(adapter.calls.updateDoc.length, before);
});

test('siyuan: double edit keeps both sides as a conflict and never overwrites either side', async () => {
  const db = createDb();
  seedState(db, { projects: [{ id: 'p1', name: 'Alpha' }] });
  saveLocalDoc(db, 'p1', '', '# Base');
  const adapter = createFakeSiYuan();
  const cfg = { siyuan: { enabled: true, notebookId: 'nb', rootPath: '/WB', adapter } };

  await syncOnce(db, cfg);
  const docId = adapter.calls.createDoc[0].id;

  saveLocalDoc(db, 'p1', '', '# Local changed');
  const remote = adapter.docs.get(docId);
  remote.markdown = '# Remote changed';
  remote.revision += 10;

  const result = await syncOnce(db, cfg);
  assert.equal(result.siyuan.documents.conflicts, 1);
  assert.equal(adapter.calls.updateDoc.length, 0);
  assert.equal(readLocalDoc(db, 'p1', '').markdown, '# Local changed');
  assert.equal(adapter.docs.get(docId).markdown, '# Remote changed');

  assert.equal(countRows(db, 'connector_conflicts', "WHERE connector = 'siyuan'"), 1);
  const conflict = db.prepare("SELECT * FROM connector_conflicts WHERE connector = 'siyuan'").get();
  assert.match(conflict.local_json, /# Local changed/);
  assert.match(conflict.remote_json, /# Remote changed/);
  assert.equal(conflict.reason, 'both_modified');

  // Repeating the sync must not duplicate conflict rows or push anything.
  await syncOnce(db, cfg);
  assert.equal(countRows(db, 'connector_conflicts', "WHERE connector = 'siyuan'"), 1);
  assert.equal(adapter.calls.updateDoc.length, 0);
});

test('siyuan: unknown blocks are preserved and destructive deletions are blocked', async () => {
  const db = createDb();
  seedState(db, {
    projects: [
      { id: 'p1', name: 'Alpha' },
      { id: 'p2', name: 'Beta' },
    ],
  });
  saveLocalDoc(db, 'p1', '', '# Plan\n\nbody');
  saveLocalDoc(db, 'p2', '', '# Keep me');
  const adapter = createFakeSiYuan();
  const cfg = { siyuan: { enabled: true, notebookId: 'nb', rootPath: '/WB', adapter } };
  await syncOnce(db, cfg);
  const p1Call = adapter.calls.createDoc.find(call => call.path === '/WB/projects/p1.md');
  const p2Call = adapter.calls.createDoc.find(call => call.path === '/WB/projects/p2.md');

  // SiYuan gains an attribute block unknown to the workbench; pull it first.
  const p1Remote = adapter.docs.get(p1Call.id);
  p1Remote.markdown = '# Plan\n\nbody\n\n{: custom="keep-me"}';
  p1Remote.revision += 1;
  await syncOnce(db, cfg);
  assert.match(readLocalDoc(db, 'p1', '').markdown, /\{: custom="keep-me"\}/);

  // Workbench edits the meaningful text and drops the attribute line locally.
  saveLocalDoc(db, 'p1', '', '# Plan edited\n\nbody');
  await syncOnce(db, cfg);
  const lastP1Update = adapter.calls.updateDoc.filter(call => call.id === p1Call.id).at(-1);
  assert.ok(lastP1Update, 'expected push update');
  assert.match(lastP1Update.markdown, /# Plan edited/);
  assert.match(lastP1Update.markdown, /\{: custom="keep-me"\}/);
  assert.equal(adapter.docs.get(p1Call.id).markdown, lastP1Update.markdown);
  assert.match(readLocalDoc(db, 'p1', '').markdown, /\{: custom="keep-me"\}/);

  // Remote deletion / empty replacement is blocked and local content stays.
  const updateCountBefore = adapter.calls.updateDoc.length;
  p1Remote.markdown = '';
  p1Remote.revision += 1;
  const blockedRemote = await syncOnce(db, cfg);
  assert.equal(blockedRemote.siyuan.documents.conflicts, 1);
  assert.equal(adapter.calls.updateDoc.length, updateCountBefore);
  assert.match(readLocalDoc(db, 'p1', '').markdown, /# Plan edited/);
  assert.equal(adapter.docs.get(p1Call.id).markdown, '');
  const remoteDeleteConflict = db.prepare(
    "SELECT reason FROM connector_conflicts WHERE connector = 'siyuan' AND entity_key = 'project:p1' ORDER BY id DESC LIMIT 1"
  ).get();
  assert.equal(remoteDeleteConflict.reason, 'remote_deletion_blocked');

  // Local clearing cannot silently delete the remote document either.
  const p2UpdatesBefore = adapter.calls.updateDoc.filter(call => call.id === p2Call.id).length;
  saveLocalDoc(db, 'p2', '', '');
  const blockedLocal = await syncOnce(db, cfg);
  assert.equal(blockedLocal.siyuan.documents.conflicts, 1);
  assert.equal(adapter.calls.updateDoc.filter(call => call.id === p2Call.id).length, p2UpdatesBefore);
  assert.equal(adapter.docs.get(p2Call.id).markdown, '# Keep me');
  const localDeleteConflict = db.prepare(
    "SELECT reason FROM connector_conflicts WHERE connector = 'siyuan' AND entity_key = 'project:p2' ORDER BY id DESC LIMIT 1"
  ).get();
  assert.equal(localDeleteConflict.reason, 'local_deletion_blocked');
});

test('siyuan: offline failures stay queued in SQLite across restart and retry safely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connectors-test-'));
  const dbPath = join(dir, 'work.sqlite');
  try {
    let db = createDb(dbPath);
    seedState(db, { projects: [{ id: 'p1', name: 'Alpha' }] });
    saveLocalDoc(db, 'p1', '', '# Offline draft');
    const adapter = createFakeSiYuan();
    const cfg = { siyuan: { enabled: true, notebookId: 'nb', rootPath: '/WB', adapter } };

    adapter.failCreate = true;
    const failedCreate = await syncOnce(db, cfg);
    assert.equal(failedCreate.siyuan.pendingRetries, 1);
    assert.equal(countRows(db, 'connector_retries', "WHERE connector = 'siyuan' AND operation = 'create_doc'"), 1);
    assert.equal(readLocalDoc(db, 'p1', '').markdown, '# Offline draft');
    assert.equal(adapter.docs.size, 0);
    db.close();

    // Restart process/database connection; the retry queue is still there.
    db = createDb(dbPath);
    adapter.failCreate = false;
    const recoveredCreate = await syncOnce(db, cfg);
    assert.equal(recoveredCreate.siyuan.documents.created, 1);
    assert.equal(recoveredCreate.siyuan.pendingRetries, 0);
    assert.equal(countRows(db, 'connector_retries', "WHERE connector = 'siyuan'"), 0);
    assert.equal(adapter.docs.size, 1);
    const docId = adapter.calls.createDoc[0].id;
    assert.equal(adapter.docs.get(docId).markdown, '# Offline draft');

    // Local edit while remote update is offline.
    saveLocalDoc(db, 'p1', '', '# Offline draft v2');
    adapter.failUpdate = true;
    const failedUpdate = await syncOnce(db, cfg);
    assert.equal(failedUpdate.siyuan.pendingRetries, 1);
    assert.equal(countRows(db, 'connector_retries', "WHERE connector = 'siyuan' AND operation = 'update_doc'"), 1);
    assert.equal(adapter.docs.get(docId).markdown, '# Offline draft');
    assert.equal(readLocalDoc(db, 'p1', '').markdown, '# Offline draft v2');
    db.close();

    db = createDb(dbPath);
    adapter.failUpdate = false;
    const recoveredUpdate = await syncOnce(db, cfg);
    assert.equal(recoveredUpdate.siyuan.documents.pushed, 1);
    assert.equal(recoveredUpdate.siyuan.pendingRetries, 0);
    assert.equal(adapter.docs.get(docId).markdown, '# Offline draft v2');
    assert.equal(countRows(db, 'connector_retries', "WHERE connector = 'siyuan'"), 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Todoist contracts
// ---------------------------------------------------------------------------

test('todoist: dedicated project id only, excludes Feishu/Outlook, inbox is suggestion-only', async () => {
  const db = createDb();
  seedState(db, {
    projects: [{ id: 'p1', name: 'Alpha' }],
    tasks: [
      {
        id: 'wait1',
        projectId: 'p1',
        title: 'Waiting for client',
        due: null,
        status: 'waiting',
        completedAt: null,
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    ],
  });
  const adapter = createFakeTodoist([
    {
      id: 'td1',
      projectId: 'work',
      title: 'Do work',
      due: '2026-12-20',
      status: 'todo',
      completedAt: null,
      updatedAt: '2026-12-18T03:00:00.000Z',
    },
    { id: 'td-other', projectId: 'personal', title: 'Other project', status: 'todo' },
    { id: 'td-feishu', projectId: 'work', title: 'Feishu meeting', status: 'todo', source: 'feishu' },
    { id: 'td-outlook', projectId: 'work', title: 'Outlook appointment', status: 'todo', labels: ['Outlook'] },
  ], [{ id: 'in1', title: 'Inbox idea', due: null }]);

  const cfg = {
    todoist: {
      enabled: true,
      projectId: 'work',
      localProjectId: 'p1',
      adapter,
    },
  };
  const result = await syncOnce(db, cfg);
  assert.equal(result.todoist.enabled, true);
  assert.equal(result.todoist.pulled, 1);
  assert.equal(result.todoist.createdLocal, 1);
  assert.equal(result.todoist.skippedExcluded, 2);
  assert.equal(result.todoist.suggestions, 1);
  assert.equal(adapter.calls.createTask.length, 0, 'waiting task must not be pushed');

  const state = readState(db);
  const imported = state.tasks.find(task => task.id === 'todoist:td1');
  assert.deepEqual(imported, {
    id: 'todoist:td1',
    projectId: 'p1',
    title: 'Do work',
    due: '2026-12-20',
    status: 'todo',
    completedAt: null,
    updatedAt: '2026-12-18T03:00:00.000Z',
  });
  assert.ok(!state.tasks.some(task => ['todoist:td-other', 'todoist:td-feishu', 'todoist:td-outlook'].includes(task.id)));
  assert.ok(!state.tasks.some(task => task.title === 'Inbox idea'));
  assert.equal(state.tasks.find(task => task.id === 'wait1').status, 'waiting');

  assert.equal(state.inbox.length, 1);
  assert.equal(state.inbox[0].id, 'todoist-inbox:in1');
  assert.equal(state.inbox[0].type, 'todoist_inbox_suggestion');
  assert.equal(state.inbox[0].status, 'suggested');
  assert.equal(state.inbox[0].suggestedProjectId, 'work');
  assert.equal(state.inbox[0].title, 'Inbox idea');

  // Idempotent re-run: no duplicate task, no duplicate suggestion, no auto-adoption.
  const second = await syncOnce(db, cfg);
  assert.equal(second.todoist.suggestions, 0);
  assert.equal(second.todoist.createdLocal, 0);
  const stateAgain = readState(db);
  assert.equal(stateAgain.tasks.length, 2);
  assert.equal(stateAgain.inbox.length, 1);
  assert.equal(adapter.calls.createTask.length, 0);
});

test('todoist: bidirectional add/modify/complete, idempotency and conflict preservation', async () => {
  const db = createDb();
  seedState(db, {
    projects: [{ id: 'p1', name: 'Alpha' }],
    tasks: [
      {
        id: 't1',
        projectId: 'p1',
        title: 'Local task',
        due: '2026-12-21',
        status: 'todo',
        completedAt: null,
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    ],
  });
  const adapter = createFakeTodoist();
  const cfg = {
    todoist: {
      enabled: true,
      projectId: 'work',
      localProjectId: 'p1',
      adapter,
    },
  };

  await syncOnce(db, cfg);
  assert.equal(adapter.calls.createTask.length, 1);
  const todoistId = adapter.calls.createTask[0] && [...adapter.tasks.keys()][0];
  assert.ok(todoistId);
  assert.equal(readState(db).tasks.length, 1);
  assert.equal(countRows(db, 'todoist_links'), 1);

  await syncOnce(db, cfg);
  assert.equal(adapter.calls.createTask.length, 1, 'second sync must not create again');

  // Remote edit -> local update.
  adapter.tasks.get(todoistId).title = 'Remote edit';
  adapter.tasks.get(todoistId).due = '2026-12-22';
  adapter.tasks.get(todoistId).updatedAt = '2026-12-18T04:00:00.000Z';
  const pulled = await syncOnce(db, cfg);
  assert.equal(pulled.todoist.updatedLocal, 1);
  const afterPull = readState(db).tasks.find(task => task.id === 't1');
  assert.equal(afterPull.title, 'Remote edit');
  assert.equal(afterPull.due, '2026-12-22');
  assert.equal(afterPull.updatedAt, '2026-12-18T04:00:00.000Z');

  // Local edit -> push update.
  mutateStateDirect(db, state => {
    const task = state.tasks.find(item => item.id === 't1');
    task.title = 'Local edit';
    task.due = '2026-12-23';
    task.updatedAt = '2026-12-18T05:00:00.000Z';
  });
  const pushed = await syncOnce(db, cfg);
  assert.equal(pushed.todoist.pushed, 1);
  assert.equal(adapter.calls.updateTask.length, 1);
  assert.deepEqual(adapter.calls.updateTask[0].patch, { title: 'Local edit', due: '2026-12-23' });
  assert.equal(adapter.tasks.get(todoistId).title, 'Local edit');
  const updateCount = adapter.calls.updateTask.length;
  await syncOnce(db, cfg);
  assert.equal(adapter.calls.updateTask.length, updateCount);

  // Local completion -> complete on Todoist.
  mutateStateDirect(db, state => {
    const task = state.tasks.find(item => item.id === 't1');
    task.status = 'done';
    task.completedAt = '2026-12-18T10:00:00.000Z';
    task.updatedAt = '2026-12-18T10:00:00.000Z';
  });
  const completed = await syncOnce(db, cfg);
  assert.equal(completed.todoist.completedRemote, 1);
  assert.equal(adapter.calls.completeTask.length, 1);
  assert.equal(adapter.calls.completeTask[0].completedAt, '2026-12-18T10:00:00.000Z');
  assert.equal(adapter.tasks.get(todoistId).status, 'done');
  const completeCount = adapter.calls.completeTask.length;
  await syncOnce(db, cfg);
  assert.equal(adapter.calls.completeTask.length, completeCount);

  // Double edit -> conflict, no overwrite on either side, no duplicate rows.
  mutateStateDirect(db, state => {
    const task = state.tasks.find(item => item.id === 't1');
    task.title = 'Local after';
  });
  adapter.tasks.get(todoistId).title = 'Remote after';
  adapter.tasks.get(todoistId).updatedAt = '2026-12-18T11:00:00.000Z';
  const updateCountBeforeConflict = adapter.calls.updateTask.length;
  const completeCountBeforeConflict = adapter.calls.completeTask.length;
  const conflictResult = await syncOnce(db, cfg);
  assert.equal(conflictResult.todoist.conflicts, 1);
  assert.equal(adapter.calls.updateTask.length, updateCountBeforeConflict);
  assert.equal(adapter.calls.completeTask.length, completeCountBeforeConflict);
  assert.equal(readState(db).tasks.find(task => task.id === 't1').title, 'Local after');
  assert.equal(adapter.tasks.get(todoistId).title, 'Remote after');
  assert.equal(countRows(db, 'connector_conflicts', "WHERE connector = 'todoist'"), 1);

  await syncOnce(db, cfg);
  assert.equal(countRows(db, 'connector_conflicts', "WHERE connector = 'todoist'"), 1);
});

test('todoist: offline create retries persistently with the same requestId after lost response', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connectors-test-'));
  const dbPath = join(dir, 'work.sqlite');
  try {
    let db = createDb(dbPath);
    seedState(db, {
      projects: [{ id: 'p1', name: 'Alpha' }],
      tasks: [
        {
          id: 't1',
          projectId: 'p1',
          title: 'Offline create',
          due: null,
          status: 'todo',
          completedAt: null,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      ],
    });
    const adapter = createFakeTodoist();
    adapter.failCreateAfterCommitOnce = true;
    const cfg = {
      todoist: { enabled: true, projectId: 'work', localProjectId: 'p1', adapter },
    };

    const first = await syncOnce(db, cfg);
    assert.equal(first.todoist.errors, 1);
    assert.equal(first.todoist.pendingRetries, 1);
    assert.equal(countRows(db, 'connector_retries', "WHERE connector = 'todoist' AND operation = 'create'"), 1);
    assert.equal(adapter.tasks.size, 1, 'fake server committed before response was lost');
    assert.equal(countRows(db, 'todoist_links'), 0);
    assert.equal(readState(db).tasks.length, 1);
    db.close();

    // Restart with the same remote state; retry must reuse the persisted requestId.
    db = createDb(dbPath);
    const second = await syncOnce(db, cfg);
    assert.equal(second.todoist.createdRemote, 1);
    assert.equal(second.todoist.pendingRetries, 0);
    assert.equal(adapter.tasks.size, 1, 'idempotent request must not create a duplicate remote task');
    assert.equal(adapter.calls.createTask.length, 2);
    assert.equal(
      adapter.calls.createTask[0].opts.requestId,
      adapter.calls.createTask[1].opts.requestId
    );
    assert.equal(countRows(db, 'todoist_links'), 1);
    assert.equal(readState(db).tasks.length, 1, 'no duplicate local task should be imported');
    const link = db.prepare('SELECT * FROM todoist_links').get();
    assert.equal(link.local_task_id, 't1');
    assert.equal(link.todoist_id, [...adapter.tasks.keys()][0]);
    assert.equal(countRows(db, 'connector_retries', "WHERE connector = 'todoist'"), 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Calendar contracts
// ---------------------------------------------------------------------------

test('calendar: iCal read-only sync imports new events and dedupes by id/slot', async () => {
  const db = createDb();
  seedState(db, {
    events: [
      {
        id: 'existing-1',
        title: 'Existing standup',
        date: '2026-12-18',
        start: '2026-12-18T09:00:00Z',
        end: '2026-12-18T09:30:00Z',
      },
    ],
  });
  const ical = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:existing-1',
    'DTSTART:20261218T090000Z',
    'DTEND:20261218T093000Z',
    'SUMMARY:Changed standup',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:new-1',
    'DTSTART:20261218T100000Z',
    'DTEND:20261218T110000Z',
    'SUMMARY:Planning',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:new-1-duplicate-slot',
    'DTSTART:20261218T100000Z',
    'DTEND:20261218T110000Z',
    'SUMMARY:Planning',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const parsed = parseICal(ical);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1].title, 'Planning');
  assert.equal(parsed[1].date, '2026-12-18');
  assert.equal(parsed[1].start, '2026-12-18T10:00:00Z');

  const writeCalls = [];
  const adapter = {
    async getICalText() { return ical; },
    async createEvent() { writeCalls.push('create'); throw new Error('read only'); },
    async updateEvent() { writeCalls.push('update'); throw new Error('read only'); },
    async deleteEvent() { writeCalls.push('delete'); throw new Error('read only'); },
  };
  const cfg = { calendar: { enabled: true, source: 'ical', adapter } };

  const result = await syncOnce(db, cfg);
  assert.equal(result.calendar.enabled, true);
  assert.equal(result.calendar.imported, 1);
  assert.equal(result.calendar.deduped, 2);
  assert.deepEqual(writeCalls, []);
  const state = readState(db);
  assert.equal(state.events.length, 2);
  const existing = state.events.find(event => event.id === 'existing-1');
  assert.equal(existing.title, 'Existing standup', 'read-only sync must not overwrite existing events');
  const imported = state.events.find(event => event.id === 'new-1');
  assert.deepEqual(Object.keys(imported).sort(), ['date', 'end', 'id', 'start', 'title']);
  assert.equal(imported.title, 'Planning');

  const second = await syncOnce(db, cfg);
  assert.equal(second.calendar.imported, 0);
  assert.equal(second.calendar.deduped, 3);
  assert.equal(readState(db).events.length, 2);
  assert.deepEqual(writeCalls, []);
});

test('calendar: Feishu adapter is read-only and dedupes across ids', async () => {
  const db = createDb();
  seedState(db, {});
  const writeCalls = [];
  const adapter = {
    async listEvents({ source }) {
      assert.equal(source, 'feishu');
      return [
        { id: 'f1', title: '评审', date: '2026-12-19', start: '2026-12-19T14:00:00+08:00', end: '2026-12-19T15:00:00+08:00' },
        { id: 'f2', title: '评审', date: '2026-12-19', start: '2026-12-19T14:00:00+08:00', end: '2026-12-19T15:00:00+08:00' },
      ];
    },
    async createEvent() { writeCalls.push('create'); throw new Error('read only'); },
    async updateEvent() { writeCalls.push('update'); throw new Error('read only'); },
  };
  const cfg = { calendar: { enabled: true, source: 'feishu', adapter } };
  const first = await syncOnce(db, cfg);
  assert.equal(first.calendar.imported, 1);
  assert.equal(first.calendar.deduped, 1);
  assert.equal(readState(db).events.length, 1);
  assert.deepEqual(writeCalls, []);

  const second = await syncOnce(db, cfg);
  assert.equal(second.calendar.imported, 0);
  assert.equal(second.calendar.deduped, 2);
  assert.deepEqual(writeCalls, []);
});

// ---------------------------------------------------------------------------
// Independent transaction / stale write protection
// ---------------------------------------------------------------------------

test('transactions: concurrent state writes during remote I/O are preserved (no stale overwrite)', async () => {
  const db = createDb();
  seedState(db, {
    revision: 3,
    projects: [{ id: 'p0', name: 'Base' }],
  });
  const adapter = {
    async listEvents() {
      // Simulate another request committing workbench changes while I/O awaits.
      mutateStateDirect(db, state => {
        state.projects.push({ id: 'p-concurrent', name: 'Concurrent' });
      });
      return [{
        id: 'cal-1',
        title: 'Event',
        date: '2026-12-18',
        start: '2026-12-18T09:00:00Z',
        end: '2026-12-18T10:00:00Z',
      }];
    },
  };
  const result = await syncOnce(db, { calendar: { enabled: true, source: 'feishu', adapter } });
  assert.equal(result.calendar.imported, 1);
  const state = readState(db);
  assert.equal(state.revision, 5, 'concurrent revision +1 then sync revision +1');
  assert.deepEqual(state.projects.map(project => project.id), ['p0', 'p-concurrent']);
  assert.equal(state.events.length, 1);
});

test('transactions: concurrent local document edit during remote fetch is not overwritten', async () => {
  const db = createDb();
  seedState(db, { projects: [{ id: 'p1', name: 'Alpha' }] });
  saveLocalDoc(db, 'p1', '', '# Base');
  const adapter = createFakeSiYuan();
  const cfg = { siyuan: { enabled: true, notebookId: 'nb', rootPath: '/WB', adapter } };
  await syncOnce(db, cfg);
  const docId = adapter.calls.createDoc[0].id;

  const remote = adapter.docs.get(docId);
  remote.markdown = '# Remote during edit';
  remote.revision += 1;
  adapter.onGetDoc = () => {
    // Simulate a workbench save while getDoc is in flight.
    saveLocalDoc(db, 'p1', '', '# Concurrent workbench edit');
    adapter.onGetDoc = null;
  };

  const result = await syncOnce(db, cfg);
  assert.equal(result.siyuan.documents.conflicts, 1);
  assert.equal(readLocalDoc(db, 'p1', '').markdown, '# Concurrent workbench edit');
  assert.equal(adapter.docs.get(docId).markdown, '# Remote during edit');
  assert.equal(adapter.calls.updateDoc.length, 0);
  const conflict = db.prepare(
    "SELECT reason FROM connector_conflicts WHERE connector = 'siyuan' AND entity_key = 'project:p1'"
  ).get();
  assert.equal(conflict.reason, 'local_changed');
});