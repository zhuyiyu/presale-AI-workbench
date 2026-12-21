import { createServer as createHttpServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ENTITY_TYPES = new Set(['tasks', 'notes', 'projects']);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MAX_BODY_BYTES = 1_048_576;
const MAX_CHANGES = 500;
const FIELDS = {
  tasks: new Set(['title', 'pid', 'prio', 'due', 'done', 'doneAt', 'rolls', 'carried', 'siyuanTaskBlockID']),
  notes: new Set(['text', 'tags']),
  projects: new Set(['name', 'type', 'stage', 'next', 'blocker', 'owner', 'status', 'siyuanBlockID', 'siyuanAvRowID', 'siyuanDocID'])
};

class HttpError extends Error {
  constructor(status, message, code = 'invalid_request') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(status, message, code) { throw new HttpError(status, message, code); }
function asObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `${name} must be an object`);
  return value;
}
function validId(value, name) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail(400, `${name} must be 1-128 safe identifier characters`);
  return value;
}
function revision(value, name = 'revision') {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) fail(400, `${name} must be a non-negative integer`);
  return number;
}
function json(value) { return JSON.stringify(value); }
function parseJson(value) { return JSON.parse(value); }

export class SyncStore {
  constructor(filename) {
    mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entities (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_revision INTEGER NOT NULL,
        updated_revision INTEGER NOT NULL,
        PRIMARY KEY (entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS tombstones (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        deleted_revision INTEGER NOT NULL,
        deleted_at TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS operations (
        op_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        operation TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        applied INTEGER NOT NULL,
        result TEXT NOT NULL,
        committed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS operations_revision_idx ON operations(revision);
      INSERT OR IGNORE INTO metadata(key, value) VALUES ('revision', '0');
      INSERT OR IGNORE INTO metadata(key, value) VALUES ('next_project_number', '1');
    `);
    this.repairMissingTaskCompletionTimes();
  }

  close() { this.db.close(); }
  repairMissingTaskCompletionTimes() {
    // Older browser operations accidentally stripped doneAt before persistence.
    // updatedAt is the closest durable timestamp for those completed tasks.
    const rows = this.db.prepare("SELECT entity_id, body FROM entities WHERE entity_type = 'tasks'").all();
    const update = this.db.prepare("UPDATE entities SET body = ? WHERE entity_type = 'tasks' AND entity_id = ?");
    for (const row of rows) {
      const body = parseJson(row.body);
      if (!body.done || body.doneAt || !(body.updatedAt || body.createdAt)) continue;
      body.doneAt = body.updatedAt || body.createdAt;
      update.run(json(body), row.entity_id);
    }
  }
  currentRevision() { return Number(this.db.prepare("SELECT value FROM metadata WHERE key = 'revision'").get().value); }
  nextProjectNumber() {
    // The persisted counter is a cache only. The database maximum is the
    // authority, preventing stale imports or a repaired database from
    // reusing a project number.
    const row = this.db.prepare("SELECT MAX(CAST(json_extract(body, '$.num') AS INTEGER)) AS max_num FROM entities WHERE entity_type = 'projects'").get();
    return Math.max(Number(row.max_num || 0) + 1, 1);
  }
  entity(type, id) {
    const row = this.db.prepare('SELECT body, created_revision, updated_revision FROM entities WHERE entity_type = ? AND entity_id = ?').get(type, id);
    return row && { ...parseJson(row.body), id, createdRevision: row.created_revision, updatedRevision: row.updated_revision };
  }
  bootstrap() {
    const entities = { tasks: [], notes: [], projects: [] };
    for (const row of this.db.prepare('SELECT entity_type, entity_id, body, created_revision, updated_revision FROM entities ORDER BY entity_type, entity_id').all()) {
      entities[row.entity_type].push({ ...parseJson(row.body), id: row.entity_id, createdRevision: row.created_revision, updatedRevision: row.updated_revision });
    }
    const tombstones = { tasks: {}, notes: {}, projects: {} };
    for (const row of this.db.prepare('SELECT entity_type, entity_id, deleted_revision FROM tombstones').all()) tombstones[row.entity_type][row.entity_id] = row.deleted_revision;
    return { revision: this.currentRevision(), nextProjectNumber: this.nextProjectNumber(), entities, tombstones };
  }
  status() {
    const count = this.db.prepare('SELECT COUNT(*) AS count FROM operations').get().count;
    return { ok: true, revision: this.currentRevision(), nextProjectNumber: this.nextProjectNumber(), operationCount: count };
  }
  changes(since, limit) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), MAX_CHANGES);
    // Cursoring is by authoritative revision, so only state-changing rows belong
    // in this feed. Rejected attempts remain in operations for idempotency/audit.
    const rows = this.db.prepare('SELECT op_id, revision, operation, entity_type, entity_id, applied, result, committed_at FROM operations WHERE revision > ? AND applied = 1 ORDER BY revision ASC LIMIT ?').all(since, safeLimit);
    const lastRevision = rows.length ? rows[rows.length - 1].revision : since;
    const hasMore = rows.length === safeLimit && Boolean(this.db.prepare('SELECT 1 FROM operations WHERE revision > ? AND applied = 1 LIMIT 1').get(lastRevision));
    return {
      fromRevision: since,
      revision: this.currentRevision(),
      hasMore,
      operations: rows.map(row => ({ opId: row.op_id, revision: row.revision, operation: row.operation, entityType: row.entity_type, entityId: row.entity_id, applied: Boolean(row.applied), result: parseJson(row.result), committedAt: row.committed_at }))
    };
  }
  apply(input) {
    const op = asObject(input, 'operation');
    const opId = validId(op.opId, 'opId');
    const operation = op.operation;
    if (!['create', 'patch', 'delete'].includes(operation)) fail(400, 'operation must be create, patch, or delete');
    const entityType = op.entityType;
    if (!ENTITY_TYPES.has(entityType)) fail(400, 'entityType must be tasks, notes, or projects');
    const entityId = validId(op.entityId, 'entityId');
    const patch = operation === 'delete' ? {} : asObject(op.patch, 'patch');
    for (const key of Object.keys(patch)) if (!FIELDS[entityType].has(key)) fail(400, `field ${key} is not writable for ${entityType}`);
    if (Object.prototype.hasOwnProperty.call(patch, 'id') || Object.prototype.hasOwnProperty.call(patch, 'num')) fail(400, 'id and num are server-managed');
    if (entityType === 'projects' && operation === 'create' && (typeof patch.name !== 'string' || !patch.name.trim())) fail(400, 'projects require a non-empty name');
    if (entityType === 'tasks' && operation === 'create' && (typeof patch.title !== 'string' || !patch.title.trim())) fail(400, 'tasks require a non-empty title');
    if (entityType === 'notes' && operation === 'create' && typeof patch.text !== 'string') fail(400, 'notes require text');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.db.prepare('SELECT result FROM operations WHERE op_id = ?').get(opId);
      if (previous) { this.db.exec('COMMIT'); return { ...parseJson(previous.result), idempotent: true }; }

      const tombstone = this.db.prepare('SELECT deleted_revision FROM tombstones WHERE entity_type = ? AND entity_id = ?').get(entityType, entityId);
      const existing = this.entity(entityType, entityId);
      let applied = true;
      let result;
      let nextProjectNumber = this.nextProjectNumber();
      const nextRevision = this.currentRevision() + 1;
      const committedAt = new Date().toISOString();

      if (operation === 'delete') {
        if (tombstone) {
          applied = false;
          result = { revision: tombstone.deleted_revision, operation, entityType, entityId, deleted: true, reason: 'already_deleted' };
        } else {
          this.db.prepare('DELETE FROM entities WHERE entity_type = ? AND entity_id = ?').run(entityType, entityId);
          this.db.prepare('INSERT INTO tombstones(entity_type, entity_id, deleted_revision, deleted_at) VALUES (?, ?, ?, ?)').run(entityType, entityId, nextRevision, committedAt);
          result = { revision: nextRevision, operation, entityType, entityId, deleted: true };
        }
      } else if (tombstone) {
        // A later client operation cannot resurrect a server-deleted entity.
        applied = false;
        result = { revision: tombstone.deleted_revision, operation, entityType, entityId, deleted: true, reason: 'delete_wins' };
      } else if (operation === 'create' && existing) {
        applied = false;
        result = { revision: existing.updatedRevision, operation, entityType, entityId, entity: existing, reason: 'already_exists' };
      } else if (operation === 'patch' && !existing) {
        applied = false;
        result = { revision: this.currentRevision(), operation, entityType, entityId, missing: true, reason: 'not_found' };
      } else {
        const body = { ...(existing || {}), ...patch };
        if (operation === 'create') {
          body.createdAt = committedAt;
          if (entityType === 'projects') {
            body.num = nextProjectNumber;
            nextProjectNumber += 1;
          }
        }
        body.updatedAt = committedAt;
        const createdRevision = existing ? existing.createdRevision : nextRevision;
        this.db.prepare(`INSERT INTO entities(entity_type, entity_id, body, created_revision, updated_revision)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(entity_type, entity_id) DO UPDATE SET body = excluded.body, updated_revision = excluded.updated_revision`).run(entityType, entityId, json(body), createdRevision, nextRevision);
        result = { revision: nextRevision, operation, entityType, entityId, entity: { ...body, id: entityId, createdRevision, updatedRevision: nextRevision } };
      }

      const storedRevision = result.revision;
      if (applied) {
        this.db.prepare("UPDATE metadata SET value = ? WHERE key = 'revision'").run(String(nextRevision));
        if (entityType === 'projects' && operation === 'create') this.db.prepare("UPDATE metadata SET value = ? WHERE key = 'next_project_number'").run(String(nextProjectNumber));
      }
      const stored = { ...result, revision: storedRevision };
      this.db.prepare('INSERT INTO operations(op_id, revision, operation, entity_type, entity_id, applied, result, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(opId, storedRevision, operation, entityType, entityId, applied ? 1 : 0, json(stored), committedAt);
      this.db.exec('COMMIT');
      return stored;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  }
}

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) fail(413, 'request body exceeds 1 MiB', 'payload_too_large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail(400, 'request body must be valid JSON'); }
}
function respond(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(json(payload));
}

function dashboardOperation(result, opId) {
  if (!result || !ENTITY_TYPES.has(result.entityType) || !result.entityId) return null;
  const prefix = result.entityType.slice(0, -1);
  if (result.deleted) {
    return { id: opId, type: `${prefix}.delete`, payload: { id: result.entityId, deletedRevision: result.revision } };
  }
  if (!result.entity) return null;
  return { id: opId, type: `${prefix}.upsert`, payload: { entity: result.entity } };
}

function legacyToOperation(store, raw) {
  const item = asObject(raw, 'dashboard operation');
  const type = item.type;
  const payload = asObject(item.payload, 'dashboard operation payload');
  const entity = payload.entity || {};
  const map = {
    'task.upsert': 'tasks', 'task.delete': 'tasks',
    'note.upsert': 'notes', 'note.delete': 'notes',
    'project.upsert': 'projects', 'project.delete': 'projects'
  };
  const entityType = map[type];
  if (!entityType) fail(400, `unsupported dashboard operation ${type}`);
  const entityId = validId(entity.id || payload.id, 'entity id');
  const operation = type.endsWith('.delete') ? 'delete' : (store.entity(entityType, entityId) ? 'patch' : 'create');
  const patch = { ...(entity || {}) };
  delete patch.id;
  delete patch.num;
  delete patch.createdAt;
  delete patch.updatedAt;
  delete patch.createdRevision;
  delete patch.updatedRevision;
  delete patch.carried;
  delete patch._s;
  return { opId: validId(item.id, 'operation id'), operation, entityType, entityId, patch };
}

export function createSyncServer({ database = './data/sync.sqlite' } = {}) {
  const store = new SyncStore(database);
  const server = createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/healthz') return respond(response, 200, { ok: true });
      if (request.method === 'GET' && url.pathname === '/api/sync/status') return respond(response, 200, store.status());
      if (request.method === 'GET' && url.pathname === '/api/sync/bootstrap') return respond(response, 200, store.bootstrap());
       if (request.method === 'GET' && url.pathname === '/api/sync/changes') return respond(response, 200, store.changes(revision(url.searchParams.get('since') || 0, 'since'), url.searchParams.get('limit')));
       if (request.method === 'POST' && url.pathname === '/api/sync/ops') return respond(response, 200, store.apply(await readBody(request)));
       if (request.method === 'POST' && url.pathname === '/sync') {
         const body = asObject(await readBody(request), 'sync request');
         const baseRevision = revision(body.baseRevision || 0, 'baseRevision');
         const incoming = Array.isArray(body.operations) ? body.operations : [];
         if (incoming.length > MAX_CHANGES) fail(400, `operations may contain at most ${MAX_CHANGES} items`);
         // Pull before push so a client always applies the authority's earlier
         // decisions before rendering its own accepted operations.
         const before = store.changes(baseRevision, MAX_CHANGES);
         const results = incoming.map(raw => store.apply(legacyToOperation(store, raw)));
          const after = store.changes(before.revision, MAX_CHANGES);
          const incomingIds = new Set(incoming.map(item => item.id));
          const echoed = results.map((result, index) => dashboardOperation(result, incoming[index] && incoming[index].id)).filter(Boolean);
          // The post-push feed includes the just-accepted operations. Keep any
          // other concurrent authority changes, but never return an incoming
          // operation through both the remote and echoed paths.
          const remote = before.operations.concat(after.operations)
            .filter(item => !incomingIds.has(item.opId))
            .map(item => dashboardOperation(item.result, item.opId)).filter(Boolean);
         const ackClientSeq = incoming.length ? Math.max(...incoming.map(item => Number(item.seq) || 0)) : 0;
         return respond(response, 200, {
           ok: true,
           ackClientSeq,
           revision: store.currentRevision(),
           ops: remote.concat(echoed),
           hasMore: before.hasMore || after.hasMore
         });
       }
      return respond(response, 404, { error: { code: 'not_found', message: 'route not found' } });
    } catch (error) {
      if (error instanceof HttpError) return respond(response, error.status, { error: { code: error.code, message: error.message } });
      console.error('sync-service request failed', error);
      return respond(response, 500, { error: { code: 'internal_error', message: 'internal server error' } });
    }
  });
  server.on('close', () => store.close());
  return server;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const host = process.env.SYNC_HOST || '127.0.0.1';
  const port = Number(process.env.SYNC_PORT || 8787);
  const database = process.env.SYNC_DATABASE || './data/sync.sqlite';
  const server = createSyncServer({ database });
  server.listen(port, host, () => console.log(`sync service listening on http://${host}:${port}`));
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
