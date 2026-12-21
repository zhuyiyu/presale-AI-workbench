import { createHash, randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Small shared utilities
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function asIsoNow(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now.toISOString();
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now).toISOString();
  if (typeof now === 'string') {
    const parsed = new Date(now);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function isConflictError(error) {
  if (!error) return false;
  return error.status === 409 || error.code === 'conflict' || error.code === 'CONFLICT' || error.name === 'ConflictError';
}

function errorMessage(error) {
  if (!error) return 'unknown error';
  return String(error.message || error);
}

function encodePathSegment(value) {
  return encodeURIComponent(String(value));
}

function normalizeRootPath(value) {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : '/workdashboard';
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.replace(/\/+$/, '') || '/workdashboard';
}

function fixedDocumentId(docKey) {
  return sha256Hex(`workdashboard-v2:${docKey}`).slice(0, 22);
}

// ---------------------------------------------------------------------------
// SQLite schema / transactions
// ---------------------------------------------------------------------------

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    INSERT OR IGNORE INTO app_state (id, revision, data)
      VALUES (1, 0, '{"revision":0,"projects":[],"tasks":[],"notes":[],"events":[],"inbox":[],"settings":{}}');

    CREATE TABLE IF NOT EXISTS document_versions (
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      markdown TEXT NOT NULL,
      PRIMARY KEY (project_id, task_id, version)
    );

    CREATE TABLE IF NOT EXISTS connector_documents (
      connector TEXT NOT NULL,
      doc_key TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      project_id TEXT NOT NULL DEFAULT '',
      task_id TEXT NOT NULL DEFAULT '',
      doc_id TEXT NOT NULL,
      path TEXT NOT NULL,
      baseline_markdown TEXT NOT NULL DEFAULT '',
      baseline_blocks TEXT NOT NULL DEFAULT '[]',
      remote_revision TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (connector, doc_key)
    );

    CREATE TABLE IF NOT EXISTS connector_retries (
      connector TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      operation TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (connector, entity_key, operation)
    );

    CREATE TABLE IF NOT EXISTS connector_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      connector TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      reason TEXT NOT NULL,
      local_json TEXT NOT NULL,
      remote_json TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (connector, entity_key, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS todoist_links (
      todoist_id TEXT PRIMARY KEY,
      local_task_id TEXT NOT NULL UNIQUE,
      base_json TEXT NOT NULL,
      remote_updated_at TEXT,
      last_synced_at TEXT NOT NULL
    );
  `);
}

function withTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already closed */ }
    throw error;
  }
}

function loadStateRow(db) {
  const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
  let parsed = {};
  if (row) {
    try { parsed = JSON.parse(row.data); } catch { parsed = {}; }
  }
  const revision = row ? Number(row.revision) : 0;
  const state = {
    ...(isPlainObject(parsed) ? parsed : {}),
    revision,
    projects: Array.isArray(parsed.projects) ? parsed.projects : [],
    tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
    notes: Array.isArray(parsed.notes) ? parsed.notes : [],
    events: Array.isArray(parsed.events) ? parsed.events : [],
    inbox: Array.isArray(parsed.inbox) ? parsed.inbox : [],
    settings: isPlainObject(parsed.settings) ? parsed.settings : {},
  };
  return { revision, state };
}

function writeStateRow(db, state, baseRevision) {
  const nextRevision = baseRevision + 1;
  state.revision = nextRevision;
  db.prepare('UPDATE app_state SET revision = ?, data = ? WHERE id = 1').run(
    nextRevision,
    JSON.stringify(state)
  );
  return nextRevision;
}

// ---------------------------------------------------------------------------
// Local document versions (same table as documents.mjs, transaction-safe)
// ---------------------------------------------------------------------------

function localDocGet(db, projectId, taskId = '') {
  const row = db.prepare(
    `SELECT version, markdown FROM document_versions
     WHERE project_id = ? AND task_id = ?
     ORDER BY version DESC LIMIT 1`
  ).get(projectId, taskId ?? '');
  return row ? { version: Number(row.version), markdown: row.markdown } : { version: 0, markdown: '' };
}

function localDocInsertRaw(db, projectId, taskId, markdown, expectedVersion) {
  const current = localDocGet(db, projectId, taskId);
  if (current.version !== expectedVersion) {
    return { ok: false, current };
  }
  const version = current.version + 1;
  db.prepare(
    `INSERT INTO document_versions (project_id, task_id, version, markdown)
     VALUES (?, ?, ?, ?)`
  ).run(projectId, taskId ?? '', version, markdown);
  return { ok: true, version, markdown };
}

// ---------------------------------------------------------------------------
// Persistent retry queue / conflicts / mappings
// ---------------------------------------------------------------------------

function getRetryRow(db, connector, entityKey, operation) {
  return db.prepare(
    `SELECT payload, attempts, last_error FROM connector_retries
     WHERE connector = ? AND entity_key = ? AND operation = ?`
  ).get(connector, entityKey, operation);
}

function ensureRetryRaw(db, connector, entityKey, operation, payload, now) {
  db.prepare(
    `INSERT INTO connector_retries
       (connector, entity_key, operation, payload, attempts, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, NULL, ?, ?)
     ON CONFLICT(connector, entity_key, operation) DO UPDATE SET
       payload = excluded.payload,
       updated_at = excluded.updated_at`
  ).run(connector, entityKey, operation, JSON.stringify(payload ?? {}), now, now);
}

function failRetryRaw(db, connector, entityKey, operation, payload, error, now) {
  db.prepare(
    `INSERT INTO connector_retries
       (connector, entity_key, operation, payload, attempts, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT(connector, entity_key, operation) DO UPDATE SET
       payload = excluded.payload,
       attempts = connector_retries.attempts + 1,
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`
  ).run(connector, entityKey, operation, JSON.stringify(payload ?? {}), errorMessage(error), now, now);
}

function clearRetryRaw(db, connector, entityKey, operation = null) {
  if (operation === null) {
    db.prepare('DELETE FROM connector_retries WHERE connector = ? AND entity_key = ?').run(connector, entityKey);
  } else {
    db.prepare('DELETE FROM connector_retries WHERE connector = ? AND entity_key = ? AND operation = ?')
      .run(connector, entityKey, operation);
  }
}

function countRetries(db, connector) {
  const row = db.prepare('SELECT COUNT(*) AS count FROM connector_retries WHERE connector = ?').get(connector);
  return row ? Number(row.count) : 0;
}

function insertConflictRaw(db, { connector, entityType, entityKey, reason, local, remote, now }) {
  const fingerprint = sha256Hex(stableStringify({ local, remote }));
  const info = db.prepare(
    `INSERT OR IGNORE INTO connector_conflicts
       (connector, entity_type, entity_key, reason, local_json, remote_json, fingerprint, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    connector,
    entityType,
    entityKey,
    reason || 'conflict',
    JSON.stringify(local ?? null),
    JSON.stringify(remote ?? null),
    fingerprint,
    now
  );
  return Number(info.changes) > 0;
}

function getDocMapping(db, connector, docKey) {
  const row = db.prepare(
    `SELECT * FROM connector_documents WHERE connector = ? AND doc_key = ?`
  ).get(connector, docKey);
  if (!row) return null;
  let blocks = [];
  try { blocks = JSON.parse(row.baseline_blocks); } catch { blocks = []; }
  return {
    connector: row.connector,
    docKey: row.doc_key,
    entityType: row.entity_type,
    entityId: row.entity_id,
    projectId: row.project_id,
    taskId: row.task_id,
    docId: row.doc_id,
    path: row.path,
    baselineMarkdown: row.baseline_markdown,
    baselineBlocks: Array.isArray(blocks) ? blocks : [],
    remoteRevision: row.remote_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function listDocMappings(db, connector) {
  return db.prepare(`SELECT * FROM connector_documents WHERE connector = ?`).all(connector).map(row => {
    let blocks = [];
    try { blocks = JSON.parse(row.baseline_blocks); } catch { blocks = []; }
    return {
      connector: row.connector,
      docKey: row.doc_key,
      entityType: row.entity_type,
      entityId: row.entity_id,
      projectId: row.project_id,
      taskId: row.task_id,
      docId: row.doc_id,
      path: row.path,
      baselineMarkdown: row.baseline_markdown,
      baselineBlocks: Array.isArray(blocks) ? blocks : [],
      remoteRevision: row.remote_revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}

function upsertDocMappingRaw(db, mapping, now) {
  db.prepare(
    `INSERT INTO connector_documents
       (connector, doc_key, entity_type, entity_id, project_id, task_id, doc_id, path,
        baseline_markdown, baseline_blocks, remote_revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(connector, doc_key) DO UPDATE SET
       doc_id = excluded.doc_id,
       path = excluded.path,
       baseline_markdown = excluded.baseline_markdown,
       baseline_blocks = excluded.baseline_blocks,
       remote_revision = excluded.remote_revision,
       updated_at = excluded.updated_at`
  ).run(
    mapping.connector || 'siyuan',
    mapping.docKey,
    mapping.entityType,
    mapping.entityId,
    mapping.projectId ?? '',
    mapping.taskId ?? '',
    mapping.docId,
    mapping.path,
    mapping.baselineMarkdown ?? '',
    JSON.stringify(mapping.baselineBlocks ?? []),
    mapping.remoteRevision === undefined || mapping.remoteRevision === null ? null : String(mapping.remoteRevision),
    mapping.createdAt || now,
    now
  );
}

// ---------------------------------------------------------------------------
// Markdown blocks + safe merge (protected/unknown blocks, no silent deletes)
// ---------------------------------------------------------------------------

const KNOWN_BLOCK_TYPES = new Set(['paragraph', 'heading', 'list', 'code', 'quote', 'table', 'hr']);

function makeBlock(type, markdown, explicitProtected = false, id = undefined) {
  const text = String(markdown ?? '').trim();
  const protectedBlock = Boolean(explicitProtected)
    || !KNOWN_BLOCK_TYPES.has(type)
    || /^\s*\{:[^\n]*\}\s*$/.test(text)
    || /\{\{[\s\S]*?\}\}/.test(text);
  return {
    ...(id ? { id: String(id) } : {}),
    type,
    markdown: text,
    protected: protectedBlock,
    hash: sha256Hex(`${type}\n${text}`),
  };
}

function normalizeStoredBlock(block) {
  if (!block || typeof block !== 'object') return null;
  return makeBlock(
    typeof block.type === 'string' && block.type ? block.type : 'unknown',
    typeof block.markdown === 'string' ? block.markdown : String(block.content ?? ''),
    Boolean(block.protected || block.unknown),
    block.id
  );
}

function parseMarkdownBlocks(markdown) {
  const text = String(markdown ?? '');
  if (!text.trim()) return [];
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let i = 0;

  const startsNewBlock = line =>
    /^\s*(```+|~~~+)/.test(line)
    || /^\s*\{:.*\}\s*$/.test(line)
    || /^\s*#{1,6}\s/.test(line)
    || /^\s*(?:[-*+]|\d+[.)])\s/.test(line)
    || /^\s*>/.test(line)
    || /^\s*([-*_]\s*){3,}$/.test(line);

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = line.match(/^\s*(```+|~~~+)/);
    if (fence) {
      const marker = fence[1][0];
      const start = i;
      i += 1;
      while (i < lines.length) {
        const closing = lines[i].match(/^\s*(```+|~~~+)/);
        if (closing && closing[1][0] === marker && closing[1].length >= fence[1].length) {
          i += 1;
          break;
        }
        i += 1;
      }
      blocks.push(makeBlock('code', lines.slice(start, i).join('\n')));
      continue;
    }

    if (/^\s*\{:.*\}\s*$/.test(line)) {
      blocks.push(makeBlock('attribute', line, true));
      i += 1;
      continue;
    }

    if (/^\s*#{1,6}\s/.test(line)) {
      blocks.push(makeBlock('heading', line));
      i += 1;
      continue;
    }

    if (/^\s*([-*_]\s*){3,}$/.test(line)) {
      blocks.push(makeBlock('hr', line));
      i += 1;
      continue;
    }

    if (/^\s*(?:[-*+]|\d+[.)])\s/.test(line)) {
      const start = i;
      i += 1;
      while (i < lines.length) {
        if (!lines[i].trim()) {
          // A blank line followed by another list item belongs to the same list.
          if (i + 1 < lines.length && /^\s*(?:[-*+]|\d+[.)])\s/.test(lines[i + 1])) { i += 1; continue; }
          break;
        }
        if (/^\s*(?:[-*+]|\d+[.)])\s/.test(lines[i]) || /^\s{2,}\S/.test(lines[i])) { i += 1; continue; }
        break;
      }
      blocks.push(makeBlock('list', lines.slice(start, i).join('\n')));
      continue;
    }

    if (/^\s*>/.test(line)) {
      const start = i;
      i += 1;
      while (i < lines.length && /^\s*>/.test(lines[i])) i += 1;
      blocks.push(makeBlock('quote', lines.slice(start, i).join('\n')));
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const start = i;
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) i += 1;
      blocks.push(makeBlock('table', lines.slice(start, i).join('\n')));
      continue;
    }

    const start = i;
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsNewBlock(lines[i])) i += 1;
    blocks.push(makeBlock('paragraph', lines.slice(start, i).join('\n')));
  }
  return blocks;
}

function documentView(doc) {
  const rawBlocks = Array.isArray(doc && doc.blocks) && doc.blocks.length > 0
    ? doc.blocks.map(normalizeStoredBlock).filter(Boolean)
    : null;
  let markdown;
  if (doc && typeof doc.markdown === 'string') {
    markdown = doc.markdown;
  } else if (rawBlocks) {
    markdown = rawBlocks.map(block => block.markdown).join('\n\n');
  } else {
    markdown = '';
  }
  const blocks = rawBlocks || parseMarkdownBlocks(markdown);
  return {
    markdown,
    blocks,
    revision: doc && (doc.revision ?? doc.rev) !== undefined ? (doc.revision ?? doc.rev) : null,
  };
}

function blocksContainMarkdown(blocks, markdown) {
  const target = String(markdown ?? '').trim();
  if (!target) return true;
  return blocks.some(block => block.markdown === target || block.hash === sha256Hex(`${block.type}\n${target}`));
}

function composeWithProtectedBlocks(localMarkdown, remoteBlocks) {
  let outgoing = String(localMarkdown ?? '');
  const localBlocks = parseMarkdownBlocks(outgoing);
  const extraBlocks = [];
  for (const block of remoteBlocks) {
    if (!block.protected) continue;
    const md = block.markdown;
    if (!md) continue;
    if (outgoing.includes(md.trim())) continue;
    if (extraBlocks.some(existing => existing.markdown === md)) continue;
    extraBlocks.push(block);
  }
  for (const block of extraBlocks) {
    outgoing = outgoing.trim() === ''
      ? block.markdown
      : `${outgoing.replace(/\s+$/, '')}\n\n${block.markdown}`;
  }
  const baselineBlocks = [...localBlocks];
  for (const block of extraBlocks) {
    if (!baselineBlocks.some(existing => existing.markdown === block.markdown && existing.type === block.type)) {
      baselineBlocks.push(block);
    }
  }
  // Keep any protected remote block already present in local markdown in the
  // baseline block list as well, even if markdown parsing gave it another type.
  for (const block of remoteBlocks) {
    if (!block.protected) continue;
    if (blocksContainMarkdown(baselineBlocks, block.markdown)) continue;
    baselineBlocks.push(block);
  }
  return { markdown: outgoing, blocks: baselineBlocks };
}

function planDocumentMerge({ localMarkdown, remoteMarkdown, baselineMarkdown, remoteBlocks }) {
  const localChanged = localMarkdown !== baselineMarkdown;
  const remoteChanged = remoteMarkdown !== baselineMarkdown;
  if (!localChanged && !remoteChanged) {
    return { action: 'none' };
  }
  if (localChanged && remoteChanged) {
    if (localMarkdown === remoteMarkdown) {
      return { action: 'converge' };
    }
    return {
      action: 'conflict',
      reason: remoteMarkdown.trim() === '' && baselineMarkdown.trim() !== ''
        ? 'remote_deletion_blocked'
        : 'both_modified',
    };
  }
  if (!localChanged && remoteChanged) {
    if (remoteMarkdown.trim() === '' && baselineMarkdown.trim() !== '') {
      return { action: 'conflict', reason: 'remote_deletion_blocked' };
    }
    return { action: 'apply_remote' };
  }
  // localChanged && !remoteChanged
  if (localMarkdown.trim() === '' && baselineMarkdown.trim() !== '') {
    return { action: 'conflict', reason: 'local_deletion_blocked' };
  }
  const composed = composeWithProtectedBlocks(localMarkdown, remoteBlocks);
  return { action: 'push_local', ...composed };
}

// ---------------------------------------------------------------------------
// SiYuan connector
// ---------------------------------------------------------------------------

function newSiYuanResult(enabled) {
  return {
    enabled,
    documents: { created: 0, pushed: 0, pulled: 0, converged: 0, conflicts: 0, skipped: 0, errors: 0 },
    notes: { created: 0, pushed: 0, pulled: 0, adopted: 0, converged: 0, conflicts: 0, errors: 0 },
    pendingRetries: 0,
  };
}

function verifyDocEntityInState(state, spec) {
  if (spec.entityType === 'project_doc') {
    return state.projects.some(project => project && project.id === spec.entityId);
  }
  if (spec.entityType === 'task_doc') {
    const task = state.tasks.find(item => item && item.id === spec.entityId);
    return Boolean(task) && (task.projectId ?? '') === (spec.projectId ?? '');
  }
  return true;
}

function makeDocSpecForProject(db, project, rootPath, pathPrefix) {
  const projectId = String(project.id);
  const docKey = `project:${projectId}`;
  const local = localDocGet(db, projectId, '');
  return {
    docKey,
    entityType: 'project_doc',
    entityId: projectId,
    projectId,
    taskId: '',
    docId: fixedDocumentId(docKey),
    path: `${rootPath}/projects/${encodePathSegment(projectId)}.md`,
    resultBucket: 'documents',
    localMarkdown: local.markdown,
    localVersion: local.version,
    observedMarkdown: local.markdown,
  };
}

function makeDocSpecForTask(db, task, rootPath) {
  const taskId = String(task.id);
  const projectId = task.projectId === undefined || task.projectId === null ? '' : String(task.projectId);
  const docKey = `task:${taskId}`;
  const local = localDocGet(db, projectId, taskId);
  return {
    docKey,
    entityType: 'task_doc',
    entityId: taskId,
    projectId,
    taskId,
    docId: fixedDocumentId(docKey),
    path: `${rootPath}/tasks/${encodePathSegment(projectId || 'unassigned')}/${encodePathSegment(taskId)}.md`,
    resultBucket: 'documents',
    localMarkdown: local.markdown,
    localVersion: local.version,
    observedMarkdown: local.markdown,
  };
}

function makeDocSpecForNote(note, rootPath) {
  const noteId = String(note.id);
  const projectId = note.projectId === undefined || note.projectId === null ? '' : String(note.projectId);
  const text = typeof note.text === 'string' ? note.text : String(note.text ?? '');
  const docKey = `note:${noteId}`;
  return {
    docKey,
    entityType: 'note',
    entityId: noteId,
    projectId,
    taskId: '',
    docId: fixedDocumentId(docKey),
    path: `${rootPath}/notes/${encodePathSegment(noteId)}.md`,
    resultBucket: 'notes',
    localMarkdown: text,
    localVersion: null,
    observedMarkdown: text,
    observedProjectId: projectId,
  };
}

function makeSpecApplyCallbacks(db, spec) {
  if (spec.entityType === 'note') {
    return {
      applyRemoteInTx(remoteMarkdown) {
        const { revision, state } = loadStateRow(db);
        const note = state.notes.find(item => item && item.id === spec.entityId);
        if (!note) return { ok: false, conflict: 'local_deleted' };
        const currentText = typeof note.text === 'string' ? note.text : String(note.text ?? '');
        const currentProject = note.projectId === undefined || note.projectId === null ? '' : String(note.projectId);
        if (currentText !== spec.observedMarkdown || currentProject !== spec.observedProjectId) {
          return { ok: false, conflict: 'local_changed' };
        }
        note.text = remoteMarkdown;
        return { ok: true, stateChanged: true, state, baseRevision: revision };
      },
      persistPushedLocalInTx(outgoingMarkdown) {
        const { state } = loadStateRow(db);
        const note = state.notes.find(item => item && item.id === spec.entityId);
        if (!note) return { ok: true };
        const currentText = typeof note.text === 'string' ? note.text : String(note.text ?? '');
        const currentProject = note.projectId === undefined || note.projectId === null ? '' : String(note.projectId);
        if (currentText !== spec.observedMarkdown || currentProject !== spec.observedProjectId) {
          return { ok: true }; // concurrent local edit wins; baseline stays remote state for next round
        }
        if (outgoingMarkdown === currentText) return { ok: true };
        const { revision, state: freshState } = loadStateRow(db);
        const freshNote = freshState.notes.find(item => item && item.id === spec.entityId);
        if (!freshNote) return { ok: true };
        freshNote.text = outgoingMarkdown;
        return { ok: true, stateChanged: true, state: freshState, baseRevision: revision };
      },
    };
  }

  return {
    applyRemoteInTx(remoteMarkdown) {
      const { state } = loadStateRow(db);
      if (!verifyDocEntityInState(state, spec)) return { ok: false, conflict: 'entity_missing' };
      const saved = localDocInsertRaw(db, spec.projectId, spec.taskId, remoteMarkdown, spec.localVersion);
      if (!saved.ok) return { ok: false, conflict: 'local_changed' };
      return { ok: true };
    },
    persistPushedLocalInTx(outgoingMarkdown) {
      const { state } = loadStateRow(db);
      if (!verifyDocEntityInState(state, spec)) return { ok: true };
      if (outgoingMarkdown === spec.observedMarkdown) return { ok: true };
      // Only advance local history when nobody edited the local document while
      // the remote write was in flight. Otherwise the next sync pushes the
      // newer local version safely on top of the updated baseline.
      localDocInsertRaw(db, spec.projectId, spec.taskId, outgoingMarkdown, spec.localVersion);
      return { ok: true };
    },
  };
}

async function syncOneSiYuanDocument(db, cfg, ctx, spec, mapping, out) {
  const adapter = cfg.adapter;
  const callbacks = makeSpecApplyCallbacks(db, spec);
  const bucket = out[spec.resultBucket];
  const docKey = spec.docKey;
  const entityKeyForRetry = docKey;
  const isNote = spec.entityType === 'note';

  let remoteDoc = null;
  try {
    if (mapping) {
      remoteDoc = await adapter.getDoc(mapping.docId);
    } else {
      // Fixed document id: this read is idempotent and also adopts a document
      // created by an earlier attempt whose response/commit was lost.
      remoteDoc = await adapter.getDoc(spec.docId);
    }
  } catch (error) {
    failRetryRaw(db, 'siyuan', entityKeyForRetry, 'sync_doc', { docId: mapping ? mapping.docId : spec.docId }, error, ctx.now);
    bucket.errors += 1;
    return;
  }

  const docId = mapping ? mapping.docId : spec.docId;

  if (remoteDoc && typeof remoteDoc.path === 'string' && remoteDoc.path) {
    const expectedRoot = normalizeRootPath(cfg.rootPath);
    if (!remoteDoc.path.startsWith(`${expectedRoot}/`) || remoteDoc.path.includes('..')) {
      const inserted = withTx(db, () => {
        clearRetryRaw(db, 'siyuan', entityKeyForRetry, 'sync_doc');
        return insertConflictRaw(db, {
          connector: 'siyuan',
          entityType: spec.entityType,
          entityKey: docKey,
          reason: 'outside_tree',
          local: isNote
            ? { text: spec.localMarkdown, projectId: spec.observedProjectId }
            : { markdown: spec.localMarkdown, version: spec.localVersion },
          remote: { id: remoteDoc.id ?? docId, path: remoteDoc.path },
          now: ctx.now,
        });
      });
      if (inserted) bucket.conflicts += 1;
      else bucket.skipped += 1;
      return;
    }
  }

  if (!remoteDoc) {
    if (mapping) {
      // Remote document disappeared. Never delete or overwrite local content.
      if (spec.localMarkdown.trim() !== '' || mapping.baselineMarkdown.trim() !== '') {
        const inserted = withTx(db, () => insertConflictRaw(db, {
          connector: 'siyuan',
          entityType: spec.entityType,
          entityKey: docKey,
          reason: 'remote_missing',
          local: isNote
            ? { text: spec.localMarkdown, projectId: spec.observedProjectId }
            : { markdown: spec.localMarkdown, version: spec.localVersion },
          remote: null,
          now: ctx.now,
        }));
        if (inserted) bucket.conflicts += 1;
        else bucket.skipped += 1;
      } else {
        bucket.skipped += 1;
      }
      withTx(db, () => clearRetryRaw(db, 'siyuan', entityKeyForRetry));
      return;
    }
    if (spec.localMarkdown.trim() === '') {
      bucket.skipped += 1;
      return;
    }
  }

  const remoteView = remoteDoc ? documentView(remoteDoc) : { markdown: '', blocks: [], revision: null };
  const baselineMarkdown = mapping ? mapping.baselineMarkdown : '';
  const baselineBlocks = mapping ? mapping.baselineBlocks.map(normalizeStoredBlock).filter(Boolean) : [];
  // Ignore exactly one exporter-added newline in the comparison only.
  const exportNewline = isNote && baselineMarkdown.length > 0 && !baselineMarkdown.endsWith('\n') &&
    [baselineMarkdown + '\n', baselineMarkdown + '\r\n'].includes(remoteView.markdown);
  const plan = planDocumentMerge({
    localMarkdown: spec.localMarkdown,
    remoteMarkdown: exportNewline ? baselineMarkdown : remoteView.markdown,
    baselineMarkdown,
    remoteBlocks: remoteView.blocks,
  });

  if (plan.action === 'none') {
    if (mapping && remoteView.revision !== null && String(remoteView.revision) !== String(mapping.remoteRevision ?? '')) {
      withTx(db, () => upsertDocMappingRaw(db, { ...mapping, remoteRevision: remoteView.revision }, ctx.now));
    }
    withTx(db, () => clearRetryRaw(db, 'siyuan', entityKeyForRetry));
    bucket.skipped += 1;
    return;
  }

  if (plan.action === 'conflict') {
    const inserted = withTx(db, () => insertConflictRaw(db, {
      connector: 'siyuan',
      entityType: spec.entityType,
      entityKey: docKey,
      reason: plan.reason,
      local: isNote
        ? { text: spec.localMarkdown, projectId: spec.observedProjectId }
        : { markdown: spec.localMarkdown, version: spec.localVersion },
      remote: remoteDoc
        ? { markdown: remoteView.markdown, revision: remoteView.revision, blocks: remoteView.blocks }
        : null,
      now: ctx.now,
    }));
    if (inserted) bucket.conflicts += 1;
    else bucket.skipped += 1;
    // A conflict is not an offline failure: do not overwrite either side and
    // do not keep retrying a destructive write.
    if (plan.reason === 'remote_deletion_blocked' || plan.reason === 'local_deletion_blocked') {
      withTx(db, () => clearRetryRaw(db, 'siyuan', entityKeyForRetry, 'update_doc'));
    }
    return;
  }

  if (plan.action === 'converge') {
    const blocks = remoteView.blocks.length > 0 ? remoteView.blocks : parseMarkdownBlocks(remoteView.markdown);
    const baselineBlocksForStore = mergeBaselineBlocks(parseMarkdownBlocks(spec.localMarkdown), blocks);
    const outcome = withTx(db, () => {
      const res = callbacks.persistPushedLocalInTx(spec.localMarkdown);
      if (res.stateChanged) writeStateRow(db, res.state, res.baseRevision);
      upsertDocMappingRaw(db, {
        connector: 'siyuan',
        docKey,
        entityType: spec.entityType,
        entityId: spec.entityId,
        projectId: spec.projectId,
        taskId: spec.taskId,
        docId,
        path: spec.path,
        baselineMarkdown: spec.localMarkdown,
        baselineBlocks: baselineBlocksForStore,
        remoteRevision: remoteView.revision,
        createdAt: mapping ? mapping.createdAt : ctx.now,
      }, ctx.now);
      clearRetryRaw(db, 'siyuan', entityKeyForRetry);
      return true;
    });
    if (outcome) bucket.converged += 1;
    return;
  }

  if (plan.action === 'apply_remote') {
    const baselineBlocksForStore = remoteView.blocks.length > 0
      ? remoteView.blocks
      : parseMarkdownBlocks(remoteView.markdown);
    const result = withTx(db, () => {
      const applied = callbacks.applyRemoteInTx(remoteView.markdown);
      if (!applied.ok) {
        const inserted = insertConflictRaw(db, {
          connector: 'siyuan',
          entityType: spec.entityType,
          entityKey: docKey,
          reason: applied.conflict || 'concurrent_local_change',
          local: isNote
            ? { text: spec.localMarkdown, projectId: spec.observedProjectId }
            : { markdown: spec.localMarkdown, version: spec.localVersion },
          remote: { markdown: remoteView.markdown, revision: remoteView.revision },
          now: ctx.now,
        });
        return { ok: false, conflictInserted: inserted };
      }
      if (applied.stateChanged) writeStateRow(db, applied.state, applied.baseRevision);
      upsertDocMappingRaw(db, {
        connector: 'siyuan',
        docKey,
        entityType: spec.entityType,
        entityId: spec.entityId,
        projectId: spec.projectId,
        taskId: spec.taskId,
        docId,
        path: spec.path,
        baselineMarkdown: remoteView.markdown,
        baselineBlocks: baselineBlocksForStore,
        remoteRevision: remoteView.revision,
        createdAt: mapping ? mapping.createdAt : ctx.now,
      }, ctx.now);
      clearRetryRaw(db, 'siyuan', entityKeyForRetry);
      return { ok: true };
    });
    if (result.ok) bucket.pulled += 1;
    else if (result.conflictInserted) bucket.conflicts += 1;
    else bucket.skipped += 1;
    return;
  }

  if (plan.action === 'push_local') {
    const outgoingMarkdown = plan.markdown;
    const outgoingBlocks = plan.blocks && plan.blocks.length > 0
      ? plan.blocks
      : parseMarkdownBlocks(outgoingMarkdown);
    const creating = !mapping;
    const operation = creating ? 'create_doc' : 'update_doc';
    const retryPayload = { docId, path: spec.path };
    if (creating && adapter.holdAmbiguousCreates && getRetryRow(db,'siyuan',entityKeyForRetry,operation)) {
      if (insertConflictRaw(db,{connector:'siyuan',entityType:spec.entityType,entityKey:docKey,reason:'verify_remote_before_recreate',local:retryPayload,remote:null,now:ctx.now})) bucket.conflicts++;
      return;
    }

    // Persist intent before touching the remote service so an offline call is
    // durable even if the process exits immediately afterwards.
    withTx(db, () => ensureRetryRaw(db, 'siyuan', entityKeyForRetry, operation, retryPayload, ctx.now));

    let remoteResult;
    try {
      if (creating) {
        remoteResult = await adapter.createDoc({
          id: docId,
          notebookId: cfg.notebookId,
          path: spec.path,
          markdown: outgoingMarkdown,
          blocks: outgoingBlocks,
        });
      } else {
        remoteResult = await adapter.updateDoc(docId, {
          markdown: outgoingMarkdown,
          baseRevision: remoteView.revision,
          blocks: outgoingBlocks,
        });
      }
    } catch (error) {
      if (isConflictError(error)) {
        const inserted = withTx(db, () => {
          clearRetryRaw(db, 'siyuan', entityKeyForRetry, operation);
          return insertConflictRaw(db, {
            connector: 'siyuan',
            entityType: spec.entityType,
            entityKey: docKey,
            reason: 'remote_changed_during_push',
            local: isNote
              ? { text: spec.localMarkdown, projectId: spec.observedProjectId }
              : { markdown: spec.localMarkdown, version: spec.localVersion },
            remote: { markdown: remoteView.markdown, revision: remoteView.revision, error: errorMessage(error) },
            now: ctx.now,
          });
        });
        if (inserted) bucket.conflicts += 1;
        return;
      }
      withTx(db, () => failRetryRaw(db, 'siyuan', entityKeyForRetry, operation, retryPayload, error, ctx.now));
      bucket.errors += 1;
      return;
    }

    const returnedRevision = remoteResult && (remoteResult.revision ?? remoteResult.rev) !== undefined
      ? (remoteResult.revision ?? remoteResult.rev)
      : null;
    const returnedDocId = remoteResult && typeof remoteResult.id === 'string' && remoteResult.id
      ? remoteResult.id
      : docId;
    const storedDocId = creating ? returnedDocId : docId;

    withTx(db, () => {
      const persisted = callbacks.persistPushedLocalInTx(outgoingMarkdown);
      if (persisted.stateChanged) writeStateRow(db, persisted.state, persisted.baseRevision);
      upsertDocMappingRaw(db, {
        connector: 'siyuan',
        docKey,
        entityType: spec.entityType,
        entityId: spec.entityId,
        projectId: spec.projectId,
        taskId: spec.taskId,
        docId: storedDocId,
        path: spec.path,
        baselineMarkdown: outgoingMarkdown,
        baselineBlocks: outgoingBlocks,
        remoteRevision: returnedRevision,
        createdAt: mapping ? mapping.createdAt : ctx.now,
      }, ctx.now);
      clearRetryRaw(db, 'siyuan', entityKeyForRetry);
    });

    if (creating) bucket.created += 1;
    else bucket.pushed += 1;
  }
}

function mergeBaselineBlocks(localBlocks, remoteBlocks) {
  const merged = [...localBlocks];
  for (const block of remoteBlocks) {
    if (!block.protected) continue;
    if (!blocksContainMarkdown(merged, block.markdown)) merged.push(block);
  }
  return merged;
}

async function discoverSiYuanNotes(db, cfg, ctx, out, existingMappings) {
  const adapter = cfg.adapter;
  if (typeof adapter.listDocs !== 'function') return;
  const rootPath = normalizeRootPath(cfg.rootPath);
  const notesPrefix = `${rootPath}/notes/`;
  let docs;
  try {
    docs = await adapter.listDocs({ notebookId: cfg.notebookId, pathPrefix: notesPrefix });
  } catch (error) {
    withTx(db, () => failRetryRaw(db, 'siyuan', '__list_notes__', 'list_docs', { pathPrefix: notesPrefix }, error, ctx.now));
    out.notes.errors += 1;
    return;
  }
  withTx(db, () => clearRetryRaw(db, 'siyuan', '__list_notes__'));
  if (!Array.isArray(docs)) return;

  const mappedDocIds = new Set(existingMappings.map(mapping => mapping.docId));
  const mappedKeys = new Set(existingMappings.map(mapping => mapping.docKey));
  const localProject = typeof cfg.defaultProjectId === 'string' ? cfg.defaultProjectId : '';

  for (const listed of docs) {
    if (!listed || typeof listed.id !== 'string' || !listed.id) continue;
    if (typeof listed.path !== 'string' || !listed.path.startsWith(notesPrefix)) continue;
    if (listed.path.includes('..')) continue;
    if (mappedDocIds.has(listed.id)) continue;

    let doc = listed;
    if (typeof listed.markdown !== 'string' && !Array.isArray(listed.blocks)) {
      try {
        doc = await adapter.getDoc(listed.id);
      } catch (error) {
        withTx(db, () => failRetryRaw(db, 'siyuan', `note:${listed.id}`, 'sync_doc', { docId: listed.id }, error, ctx.now));
        out.notes.errors += 1;
        continue;
      }
    }
    if (!doc) continue;

    const view = documentView(doc);
    const noteIdCandidate = listed.id;
    const docKey = `note:${noteIdCandidate}`;
    if (mappedKeys.has(docKey)) continue;

    const adopted = withTx(db, () => {
      const { revision, state } = loadStateRow(db);
      const existing = state.notes.find(note => note && note.id === noteIdCandidate);
      if (existing) {
        const inserted = insertConflictRaw(db, {
          connector: 'siyuan',
          entityType: 'note',
          entityKey: docKey,
          reason: 'note_id_collision',
          local: { id: existing.id, text: existing.text ?? '', projectId: existing.projectId ?? '' },
          remote: { id: docKey, markdown: view.markdown, revision: view.revision },
          now: ctx.now,
        });
        return { ok: false, conflictInserted: inserted };
      }
      const note = {
        id: noteIdCandidate,
        text: view.markdown,
        projectId: typeof doc.projectId === 'string' ? doc.projectId : localProject,
      };
      state.notes.push(note);
      writeStateRow(db, state, revision);
      upsertDocMappingRaw(db, {
        connector: 'siyuan',
        docKey,
        entityType: 'note',
        entityId: noteIdCandidate,
        projectId: note.projectId,
        taskId: '',
        docId: listed.id,
        path: listed.path,
        baselineMarkdown: view.markdown,
        baselineBlocks: view.blocks.length > 0 ? view.blocks : parseMarkdownBlocks(view.markdown),
        remoteRevision: view.revision,
      }, ctx.now);
      clearRetryRaw(db, 'siyuan', docKey);
      return { ok: true };
    });
    if (adopted.ok) {
      out.notes.adopted += 1;
      mappedDocIds.add(listed.id);
      mappedKeys.add(docKey);
    } else if (adopted.conflictInserted) {
      out.notes.conflicts += 1;
    }
  }
}

async function syncSiYuan(db, cfg, ctx) {
  if (!cfg || cfg.enabled !== true) return newSiYuanResult(false);
  const out = newSiYuanResult(true);
  const adapter = cfg.adapter;
  if (!adapter || typeof adapter.getDoc !== 'function' || typeof adapter.createDoc !== 'function' || typeof adapter.updateDoc !== 'function') {
    out.error = 'siyuan adapter requires getDoc, createDoc and updateDoc';
    return out;
  }
  if (typeof cfg.notebookId !== 'string' || !cfg.notebookId.trim()) {
    out.error = 'siyuan.notebookId is required';
    return out;
  }
  const rootPath = normalizeRootPath(cfg.rootPath);
  const { state } = loadStateRow(db);
  const mappings = listDocMappings(db, 'siyuan');
  const mappingByKey = new Map(mappings.map(mapping => [mapping.docKey, mapping]));

  const specs = [];
  for (const project of state.projects) {
    if (!project || typeof project.id !== 'string' || !project.id) continue;
    specs.push(makeDocSpecForProject(db, project, rootPath));
  }
  for (const task of state.tasks) {
    if (!task || typeof task.id !== 'string' || !task.id) continue;
    specs.push(makeDocSpecForTask(db, task, rootPath));
  }
  for (const note of state.notes) {
    if (!note || typeof note.id !== 'string' || !note.id) continue;
    specs.push(makeDocSpecForNote(note, rootPath));
  }

  for (const spec of specs) {
    const mapping = mappingByKey.get(spec.docKey) || null;
    await syncOneSiYuanDocument(db, cfg, ctx, spec, mapping, out);
  }

  // Refresh mappings before discovering notes created directly in the
  // dedicated notes tree of SiYuan.
  const refreshed = listDocMappings(db, 'siyuan');
  await discoverSiYuanNotes(db, cfg, ctx, out, refreshed);

  out.pendingRetries = countRetries(db, 'siyuan');
  return out;
}

// ---------------------------------------------------------------------------
// Todoist API v1 connector (dedicated project id only)
// ---------------------------------------------------------------------------

function newTodoistResult(enabled) {
  return {
    enabled,
    pulled: 0,
    createdLocal: 0,
    updatedLocal: 0,
    pushed: 0,
    createdRemote: 0,
    completedRemote: 0,
    converged: 0,
    conflicts: 0,
    suggestions: 0,
    skippedExcluded: 0,
    skippedWaiting: 0,
    errors: 0,
    pendingRetries: 0,
  };
}

function isExcludedSource(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const values = [];
  for (const key of ['source', 'origin', 'integration', 'externalSource', 'provider', 'via']) {
    if (raw[key] !== undefined && raw[key] !== null) values.push(String(raw[key]));
  }
  for (const key of ['labels', 'tags']) {
    const list = raw[key];
    if (Array.isArray(list)) {
      for (const item of list) values.push(String(item));
    } else if (typeof list === 'string') {
      values.push(list);
    }
  }
  return values.some(value => /(^|[^a-z])(feishu|lark|outlook)([^a-z]|$)/i.test(value) || /飞书|outlook/i.test(value));
}

function normalizeTaskStatus(value) {
  if (value === 'done' || value === true) return 'done';
  if (value === 'waiting') return 'waiting';
  return 'todo';
}

function normalizeDue(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object') {
    const date = value.date ?? value.datetime ?? value.string ?? value.start;
    return date === undefined || date === null || date === '' ? null : String(date);
  }
  return String(value);
}

function normalizeRemoteTask(raw, fallback = {}) {
  const id = raw && raw.id !== undefined && raw.id !== null
    ? String(raw.id)
    : fallback.id !== undefined && fallback.id !== null
      ? String(fallback.id)
      : '';
  const titleRaw = raw ? (raw.title ?? raw.content) : undefined;
  const title = titleRaw !== undefined && titleRaw !== null
    ? String(titleRaw)
    : String(fallback.title ?? '');
  const dueRaw = raw ? (raw.due_date ?? raw.due) : undefined;
  const due = dueRaw !== undefined ? normalizeDue(dueRaw) : normalizeDue(fallback.due);
  let status;
  if (raw && (raw.status === 'done' || raw.completed === true || raw.checked === true)) status = 'done';
  else if (raw && raw.status === 'waiting') status = 'waiting';
  else if (raw && (raw.status === 'todo' || raw.completed === false || raw.completed_at !== undefined)) status = 'todo';
  else status = normalizeTaskStatus(fallback.status);
  const completedRaw = raw ? (raw.completedAt ?? raw.completed_at) : undefined;
  const completedAt = status === 'done'
    ? (completedRaw !== undefined ? completedRaw : (fallback.completedAt ?? null))
    : null;
  const updatedRaw = raw ? (raw.updatedAt ?? raw.updated_at) : undefined;
  const updatedAt = updatedRaw !== undefined && updatedRaw !== null
    ? String(updatedRaw)
    : (fallback.updatedAt ?? null);
  return {
    raw,
    id,
    projectId: raw ? (raw.projectId ?? raw.project_id ?? null) : (fallback.projectId ?? null),
    title,
    due,
    status,
    completedAt,
    updatedAt,
  };
}

function taskComparable(task) {
  const status = task?.waiting && task.status !== 'done' ? 'waiting' : normalizeTaskStatus(task && task.status);
  const due = normalizeDue(task && task.due);
  const completedAt = status === 'done'
    ? (task && task.completedAt !== undefined && task.completedAt !== null ? String(task.completedAt) : null)
    : null;
  return {
    title: task && task.title !== undefined && task.title !== null ? String(task.title) : '',
    due,
    status,
    completedAt,
  };
}

function remoteComparable(normalized) {
  return {
    title: normalized.title,
    due: normalized.due,
    status: normalized.status === 'done' ? 'done' : 'todo',
    completedAt: normalized.status === 'done' ? (normalized.completedAt ?? null) : null,
  };
}

function parseBaseJson(link) {
  try {
    const parsed = JSON.parse(link.base_json);
    if (isPlainObject(parsed) && isPlainObject(parsed.local) && isPlainObject(parsed.remote)) {
      return parsed;
    }
  } catch { /* fall through */ }
  return { local: { title: '', due: null, status: 'todo', completedAt: null }, remote: { title: '', due: null, status: 'todo', completedAt: null } };
}

function listTodoistLinks(db) {
  return db.prepare('SELECT * FROM todoist_links').all();
}

function getTodoistLinkByLocal(db, localTaskId) {
  return db.prepare('SELECT * FROM todoist_links WHERE local_task_id = ?').get(localTaskId) || null;
}

function upsertTodoistLinkRaw(db, { todoistId, localTaskId, base, remoteUpdatedAt, now }) {
  db.prepare(
    `INSERT INTO todoist_links (todoist_id, local_task_id, base_json, remote_updated_at, last_synced_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(todoist_id) DO UPDATE SET
       local_task_id = excluded.local_task_id,
       base_json = excluded.base_json,
       remote_updated_at = excluded.remote_updated_at,
       last_synced_at = excluded.last_synced_at`
  ).run(
    String(todoistId),
    String(localTaskId),
    JSON.stringify(base),
    remoteUpdatedAt === undefined || remoteUpdatedAt === null ? null : String(remoteUpdatedAt),
    now
  );
}

function updateTodoistLinkBaseRaw(db, { todoistId, base, remoteUpdatedAt, now }) {
  db.prepare(
    `UPDATE todoist_links
     SET base_json = ?, remote_updated_at = ?, last_synced_at = ?
     WHERE todoist_id = ?`
  ).run(
    JSON.stringify(base),
    remoteUpdatedAt === undefined || remoteUpdatedAt === null ? null : String(remoteUpdatedAt),
    now,
    String(todoistId)
  );
}

async function applyRemoteTodoistTask(db, link, observedLocalTask, normalizedRemote, remoteComp, ctx, out) {
  const completedAt = remoteComp.status === 'done'
    ? (remoteComp.completedAt ?? normalizedRemote.updatedAt ?? ctx.now)
    : null;
  const updatedAt = normalizedRemote.updatedAt ?? ctx.now;
  const outcome = withTx(db, () => {
    const { revision, state } = loadStateRow(db);
    const task = state.tasks.find(item => item && item.id === link.local_task_id);
    if (!task) {
      const inserted = insertConflictRaw(db, {
        connector: 'todoist',
        entityType: 'task',
        entityKey: `task:${link.local_task_id}`,
        reason: 'local_missing',
        local: null,
        remote: remoteComp,
        now: ctx.now,
      });
      return { ok: false, conflictInserted: inserted };
    }
    if (!deepEqual(task, observedLocalTask)) {
      const inserted = insertConflictRaw(db, {
        connector: 'todoist',
        entityType: 'task',
        entityKey: `task:${link.local_task_id}`,
        reason: 'concurrent_local_change',
        local: taskComparable(task),
        remote: remoteComp,
        now: ctx.now,
      });
      return { ok: false, conflictInserted: inserted };
    }
    task.title = remoteComp.title;
    task.due = remoteComp.due;
    task.status = remoteComp.status;
    task.completedAt = completedAt;
    task.updatedAt = updatedAt;
    writeStateRow(db, state, revision);
    const base = { local: remoteComp, remote: remoteComp };
    updateTodoistLinkBaseRaw(db, {
      todoistId: link.todoist_id,
      base,
      remoteUpdatedAt: normalizedRemote.updatedAt,
      now: ctx.now,
    });
    return { ok: true };
  });
  if (outcome.ok) out.updatedLocal += 1;
  else if (outcome.conflictInserted) out.conflicts += 1;
}

function buildPendingPush(db, localTaskId, localComp, patch, needComplete, now) {
  const entityKey = `task:${localTaskId}`;
  const existing = getRetryRow(db, 'todoist', entityKey, 'push');
  let payload = null;
  if (existing) {
    try {
      const parsed = JSON.parse(existing.payload);
      if (parsed && isPlainObject(parsed.requestIds) && deepEqual(parsed.forLocal, localComp)) {
        payload = parsed;
      }
    } catch { payload = null; }
  }
  if (!payload) {
    payload = {
      forLocal: localComp,
      requestIds: { update: randomUUID(), complete: randomUUID() },
      patch,
      needComplete,
    };
  } else {
    payload.patch = patch;
    payload.needComplete = needComplete;
  }
  withTx(db, () => ensureRetryRaw(db, 'todoist', entityKey, 'push', payload, now));
  return { entityKey, payload };
}

async function pushLocalTodoistTask(db, cfg, link, localTask, base, ctx, out) {
  if (isExcludedSource(localTask)) {
    out.skippedExcluded += 1;
    return;
  }
  const localComp = taskComparable(localTask);
  if (localComp.status === 'waiting') {
    out.skippedWaiting += 1;
    return;
  }
  if (!localComp.title.trim()) {
    out.errors += 1;
    return;
  }
  const baseLocal = base.local || localComp;
  const patch = {};
  if (localComp.title !== baseLocal.title) patch.title = localComp.title;
  if (localComp.due !== baseLocal.due) patch.due = localComp.due;
  const needComplete = localComp.status === 'done' && baseLocal.status !== 'done';
  if (localComp.status !== baseLocal.status) {
    if (localComp.status === 'todo') {
      patch.status = 'todo';
      patch.completedAt = null;
    }
  }
  if (
    localComp.status === 'done'
    && baseLocal.status === 'done'
    && localComp.completedAt !== baseLocal.completedAt
  ) {
    patch.completedAt = localComp.completedAt;
  }
  const needUpdate = Object.keys(patch).length > 0;
  if (!needUpdate && !needComplete) return;

  const { entityKey, payload } = buildPendingPush(db, localTask.id, localComp, patch, needComplete, ctx.now);
  const adapter = cfg.adapter;
  const options = { requestId: undefined, projectId: cfg.projectId };

  try {
    let returnedRaw = null;
    if (needUpdate) {
      options.requestId = payload.requestIds.update;
      returnedRaw = await adapter.updateTask(link.todoist_id, patch, options);
    }
    if (needComplete) {
      options.requestId = payload.requestIds.complete;
      const completed = await adapter.completeTask(link.todoist_id, {
        completedAt: localComp.completedAt ?? ctx.now,
      }, options);
      if (completed) returnedRaw = completed;
    }
    const expected = {
      ...localComp,
      status: localComp.status,
      completedAt: localComp.status === 'done' ? (localComp.completedAt ?? ctx.now) : null,
    };
    const normalizedReturned = normalizeRemoteTask(
      returnedRaw && typeof returnedRaw === 'object' ? returnedRaw : {},
      { ...expected, id: link.todoist_id }
    );
    const remoteComp = remoteComparable(normalizedReturned);
    withTx(db, () => {
      updateTodoistLinkBaseRaw(db, {
        todoistId: link.todoist_id,
        base: { local: localComp, remote: remoteComp },
        remoteUpdatedAt: normalizedReturned.updatedAt,
        now: ctx.now,
      });
      clearRetryRaw(db, 'todoist', entityKey, 'push');
      clearRetryRaw(db, 'todoist', entityKey, 'create');
    });
    if (needUpdate) out.pushed += 1;
    if (needComplete) out.completedRemote += 1;
  } catch (error) {
    if (isConflictError(error)) {
      const inserted = withTx(db, () => {
        clearRetryRaw(db, 'todoist', entityKey, 'push');
        return insertConflictRaw(db, {
          connector: 'todoist',
          entityType: 'task',
          entityKey,
          reason: 'remote_changed_during_push',
          local: localComp,
          remote: { error: errorMessage(error) },
          now: ctx.now,
        });
      });
      if (inserted) out.conflicts += 1;
      return;
    }
    withTx(db, () => failRetryRaw(db, 'todoist', entityKey, 'push', payload, error, ctx.now));
    out.errors += 1;
  }
}

async function createRemoteTodoistTask(db, cfg, localTask, ctx, out) {
  if (isExcludedSource(localTask)) {
    out.skippedExcluded += 1;
    return { ok: false };
  }
  const localComp = taskComparable(localTask);
  if (localComp.status === 'waiting') {
    out.skippedWaiting += 1;
    return { ok: false };
  }
  if (!localComp.title.trim()) {
    out.errors += 1;
    return { ok: false };
  }
  if (getTodoistLinkByLocal(db, localTask.id)) return { ok: false };

  const entityKey = `task:${localTask.id}`;
  const existing = getRetryRow(db, 'todoist', entityKey, 'create');
  if (existing && cfg.adapter.holdAmbiguousCreates) {
    if (insertConflictRaw(db,{connector:'todoist',entityType:'task',entityKey,reason:'verify_remote_before_recreate',local:localComp,remote:null,now:ctx.now})) out.conflicts++;
    return {ok:false};
  }
  let payload = null;
  if (existing) {
    try {
      const parsed = JSON.parse(existing.payload);
      if (parsed && typeof parsed.requestId === 'string' && parsed.task) payload = parsed;
    } catch { payload = null; }
  }
  if (!payload) {
    payload = { requestId: randomUUID(), task: localComp };
  }
  withTx(db, () => ensureRetryRaw(db, 'todoist', entityKey, 'create', payload, ctx.now));

  try {
    const returned = await cfg.adapter.createTask({
      ...payload.task,
      projectId: cfg.projectId,
    }, {
      requestId: payload.requestId,
      projectId: cfg.projectId,
    });
    if (!returned || returned.id === undefined || returned.id === null || returned.id === '') {
      throw new Error('todoist createTask did not return an id');
    }
    const todoistId = String(returned.id);
    const normalizedReturned = normalizeRemoteTask(returned, payload.task);
    const remoteComp = remoteComparable(normalizedReturned);
    withTx(db, () => {
      upsertTodoistLinkRaw(db, {
        todoistId,
        localTaskId: localTask.id,
        base: { local: payload.task, remote: remoteComp },
        remoteUpdatedAt: normalizedReturned.updatedAt,
        now: ctx.now,
      });
      clearRetryRaw(db, 'todoist', entityKey);
    });
    out.createdRemote += 1;
    return { ok: true, todoistId };
  } catch (error) {
    withTx(db, () => failRetryRaw(db, 'todoist', entityKey, 'create', payload, error, ctx.now));
    out.errors += 1;
    return { ok: false };
  }
}

async function syncTodoist(db, cfg, ctx) {
  if (!cfg || cfg.enabled !== true) return newTodoistResult(false);
  const out = newTodoistResult(true);
  const adapter = cfg.adapter;
  if (!adapter || typeof adapter.listTasks !== 'function' || typeof adapter.createTask !== 'function' || typeof adapter.updateTask !== 'function' || typeof adapter.completeTask !== 'function') {
    out.error = 'todoist adapter requires listTasks, createTask, updateTask and completeTask';
    return out;
  }
  if (typeof cfg.projectId !== 'string' || !cfg.projectId.trim()) {
    out.error = 'todoist.projectId is required (dedicated project id)';
    return out;
  }
  const dedicatedProjectId = cfg.projectId;
  const localProjectId = typeof cfg.localProjectId === 'string'
    ? cfg.localProjectId
    : typeof cfg.defaultProjectId === 'string'
      ? cfg.defaultProjectId
      : '';

  let rawTasks;
  try {
    rawTasks = await adapter.listTasks({ projectId: dedicatedProjectId });
  } catch (error) {
    withTx(db, () => failRetryRaw(db, 'todoist', '__list_tasks__', 'list_tasks', { projectId: dedicatedProjectId }, error, ctx.now));
    out.errors += 1;
    out.pendingRetries = countRetries(db, 'todoist');
    return out;
  }
  withTx(db, () => clearRetryRaw(db, 'todoist', '__list_tasks__'));

  const remoteById = new Map();
  for (const raw of Array.isArray(rawTasks) ? rawTasks : []) {
    if (!raw || raw.id === undefined || raw.id === null) continue;
    const normalized = normalizeRemoteTask(raw);
    if (normalized.projectId !== dedicatedProjectId) {
      // Strictly ignore anything outside the dedicated project (including
      // inbox-like items returned by a loose adapter).
      continue;
    }
    if (isExcludedSource(raw)) {
      out.skippedExcluded += 1;
      continue;
    }
    remoteById.set(String(normalized.id), { raw, normalized });
  }

  const { state: snapshot } = loadStateRow(db);
  const snapshotTasks = new Map(snapshot.tasks.filter(task => task && task.id).map(task => [String(task.id), task]));
  const links = listTodoistLinks(db);
  const linkedTodoistIds = new Set(links.map(link => String(link.todoist_id)));
  const linkedLocalIds = new Set(links.map(link => String(link.local_task_id)));

  // 1. Merge existing links with three-way base snapshots.
  for (const link of links) {
    const localTask = snapshotTasks.get(String(link.local_task_id));
    if (localTask?.personal || localTask?.work === false || localTask?.syncTodoist === false) continue;
    const remoteEntry = remoteById.get(String(link.todoist_id));
    if (!localTask) {
      // Local task removed: never delete the Todoist task automatically.
      continue;
    }
    if (!remoteEntry) {
      // Remote task missing from list (deleted or completed outside listing):
      // never delete local data automatically.
      continue;
    }
    if (isExcludedSource(remoteEntry.raw) || isExcludedSource(localTask)) {
      out.skippedExcluded += 1;
      continue;
    }
    const base = parseBaseJson(link);
    const localComp = taskComparable(localTask);
    const remoteComp = remoteComparable(remoteEntry.normalized);
    const localChanged = !deepEqual(localComp, base.local);
    const remoteChanged = !deepEqual(remoteComp, base.remote);

    if (!localChanged && !remoteChanged) continue;

    if (localComp.status === 'waiting' && localChanged) {
      if (remoteChanged && !deepEqual(remoteComp, base.remote)) {
        const inserted = withTx(db, () => insertConflictRaw(db, {
          connector: 'todoist',
          entityType: 'task',
          entityKey: `task:${link.local_task_id}`,
          reason: 'waiting_vs_remote_change',
          local: localComp,
          remote: remoteComp,
          now: ctx.now,
        }));
        if (inserted) out.conflicts += 1;
      } else {
        out.skippedWaiting += 1;
      }
      continue;
    }

    if (localChanged && remoteChanged) {
      if (deepEqual(localComp, remoteComp)) {
        withTx(db, () => {
          updateTodoistLinkBaseRaw(db, {
            todoistId: link.todoist_id,
            base: { local: localComp, remote: remoteComp },
            remoteUpdatedAt: remoteEntry.normalized.updatedAt,
            now: ctx.now,
          });
          clearRetryRaw(db, 'todoist', `task:${link.local_task_id}`, 'push');
        });
        out.converged += 1;
      } else {
        const inserted = withTx(db, () => {
          clearRetryRaw(db, 'todoist', `task:${link.local_task_id}`, 'push');
          return insertConflictRaw(db, {
            connector: 'todoist',
            entityType: 'task',
            entityKey: `task:${link.local_task_id}`,
            reason: 'both_modified',
            local: localComp,
            remote: remoteComp,
            now: ctx.now,
          });
        });
        if (inserted) out.conflicts += 1;
      }
      continue;
    }

    if (remoteChanged && !localChanged) {
      await applyRemoteTodoistTask(db, link, localTask, remoteEntry.normalized, remoteComp, ctx, out);
      continue;
    }

    if (localChanged && !remoteChanged) {
      await pushLocalTodoistTask(db, cfg, link, localTask, base, ctx, out);
    }
  }

  // 2. Push local tasks that have no Todoist link yet. This runs before
  // importing unlinked remote tasks so a create whose response was lost can
  // be recovered idempotently with the same persisted requestId instead of
  // creating a duplicate local task from the remote listing.
  for (const task of snapshot.tasks) {
    if (!task || typeof task.id !== 'string' || !task.id) continue;
    if (task.personal || task.work === false || task.syncTodoist === false ||
        (task.createdRevision != null && task.status === 'done' && task.syncTodoist !== true)) continue;
    if (linkedLocalIds.has(task.id)) continue;
    if (getTodoistLinkByLocal(db, task.id)) continue;
    const created = await createRemoteTodoistTask(db, cfg, task, ctx, out);
    if (created.ok && created.todoistId) linkedTodoistIds.add(created.todoistId);
    linkedLocalIds.add(task.id);
  }

  const pendingCreates = db.prepare(
    `SELECT payload FROM connector_retries WHERE connector = 'todoist' AND operation = 'create'`
  ).all().map(row => {
    try { return JSON.parse(row.payload); } catch { return null; }
  }).filter(Boolean);
  const hasPendingCreateMatching = remoteComp => pendingCreates.some(payload =>
    payload && payload.task && deepEqual(payload.task, remoteComp)
  );

  // 3. Import Todoist tasks in the dedicated project that are not linked yet.
  for (const [todoistId, entry] of remoteById.entries()) {
    if (linkedTodoistIds.has(todoistId)) continue;
    const normalized = entry.normalized;
    const remoteComp = remoteComparable(normalized);
    if (hasPendingCreateMatching(remoteComp)) continue;
    const localId = `todoist:${todoistId}`;
    const existingLink = getTodoistLinkByLocal(db, localId);
    if (existingLink) continue;
    const collision = snapshotTasks.get(localId);
    if (collision) {
      if (deepEqual(taskComparable(collision), remoteComp)) {
        withTx(db, () => upsertTodoistLinkRaw(db, {
          todoistId,
          localTaskId: localId,
          base: { local: remoteComp, remote: remoteComp },
          remoteUpdatedAt: normalized.updatedAt,
          now: ctx.now,
        }));
        linkedTodoistIds.add(todoistId);
        linkedLocalIds.add(localId);
      } else {
        const inserted = withTx(db, () => insertConflictRaw(db, {
          connector: 'todoist',
          entityType: 'task',
          entityKey: `task:${localId}`,
          reason: 'local_id_collision',
          local: taskComparable(collision),
          remote: remoteComp,
          now: ctx.now,
        }));
        if (inserted) out.conflicts += 1;
      }
      continue;
    }

    const created = withTx(db, () => {
      const { revision, state } = loadStateRow(db);
      if (state.tasks.some(task => task && task.id === localId)) {
        return { ok: false };
      }
      const task = {
        id: localId,
        projectId: localProjectId,
        title: remoteComp.title,
        due: remoteComp.due,
        status: remoteComp.status,
        completedAt: remoteComp.status === 'done'
          ? (remoteComp.completedAt ?? normalized.updatedAt ?? ctx.now)
          : null,
        updatedAt: normalized.updatedAt ?? ctx.now,
      };
      state.tasks.push(task);
      writeStateRow(db, state, revision);
      upsertTodoistLinkRaw(db, {
        todoistId,
        localTaskId: localId,
        base: { local: remoteComp, remote: remoteComp },
        remoteUpdatedAt: normalized.updatedAt,
        now: ctx.now,
      });
      return { ok: true };
    });
    if (created.ok) {
      out.createdLocal += 1;
      out.pulled += 1;
      linkedTodoistIds.add(todoistId);
      linkedLocalIds.add(localId);
    }
  }

  // 4. Inbox: suggestions only, never auto-adopt into tasks.
  if (typeof adapter.listInbox === 'function') {
    let inboxItems = [];
    try {
      inboxItems = await adapter.listInbox({ projectId: dedicatedProjectId });
    } catch (error) {
      withTx(db, () => failRetryRaw(db, 'todoist', '__list_inbox__', 'list_inbox', { projectId: dedicatedProjectId }, error, ctx.now));
      out.errors += 1;
    }
    if (Array.isArray(inboxItems)) {
      withTx(db, () => clearRetryRaw(db, 'todoist', '__list_inbox__'));
      for (const raw of inboxItems) {
        if (!raw || typeof raw !== 'object') continue;
        const rawId = raw.id !== undefined && raw.id !== null ? String(raw.id) : null;
        const suggestionId = `todoist-inbox:${rawId ?? sha256Hex(stableStringify(raw)).slice(0, 24)}`;
        const added = withTx(db, () => {
          const { revision, state } = loadStateRow(db);
          const duplicate = state.inbox.some(item => item && (
            item.id === suggestionId
            || (item.type === 'todoist_inbox_suggestion' && rawId !== null && String(item.sourceTaskId) === rawId)
          ));
          if (duplicate) return false;
          state.inbox.push({
            id: suggestionId,
            type: 'todoist_inbox_suggestion',
            source: 'todoist-inbox',
            sourceTaskId: rawId,
            title: String(raw.title ?? raw.content ?? ''),
            due: normalizeDue(raw.due_date ?? raw.due),
            suggestedProjectId: dedicatedProjectId,
            status: 'suggested',
            createdAt: ctx.now,
          });
          writeStateRow(db, state, revision);
          return true;
        });
        if (added) out.suggestions += 1;
      }
    }
  }

  out.pendingRetries = countRetries(db, 'todoist');
  return out;
}

// ---------------------------------------------------------------------------
// Calendar connector (iCal / Feishu, read-only + dedupe)
// ---------------------------------------------------------------------------

function newCalendarResult(enabled) {
  return { enabled, imported: 0, deduped: 0, errors: 0, pendingRetries: 0 };
}

function parseICalDate(value, params = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^\d{8}$/.test(raw)) {
    return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (m) {
    const [, y, mo, d, h, mi, s, z] = m;
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}${z ? 'Z' : ''}`;
    if (z) return iso;
    return params.TZID ? iso : iso;
  }
  return raw;
}

function unescapeICalText(value) {
  return String(value ?? '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

export function parseICal(text) {
  const unfolded = [];
  for (const line of String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    if (/^[ \t]/.test(line) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else {
      unfolded.push(line);
    }
  }
  const events = [];
  let current = null;
  for (const line of unfolded) {
    if (line === 'BEGIN:VEVENT') { current = {}; continue; }
    if (line === 'END:VEVENT') {
      if (current) {
        const start = parseICalDate(current.DTSTART?.value, current.DTSTART?.params);
        const endRaw = parseICalDate(current.DTEND?.value, current.DTEND?.params);
        const end = endRaw || start;
        if (start) {
          const title = unescapeICalText(current.SUMMARY?.value ?? '');
          const uid = current.UID?.value ? String(current.UID.value).trim() : '';
          const date = start.length >= 10 ? start.slice(0, 10) : start;
          events.push({
            id: uid || `ical:${sha256Hex(stableStringify({ title, date, start, end })).slice(0, 24)}`,
            title,
            date,
            start,
            end,
          });
        }
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const left = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const parts = left.split(';');
    const key = parts.shift().toUpperCase();
    const params = {};
    for (const part of parts) {
      const eq = part.indexOf('=');
      if (eq !== -1) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
    }
    current[key] = { value, params };
  }
  return events;
}

function toDateString(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return value === undefined || value === null ? '' : String(value);
}

function normalizeCalendarEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title ?? raw.summary ?? raw.subject ?? '').trim();
  const startRaw = toDateString(raw.start ?? raw.startTime ?? raw.dtstart ?? raw.date).trim();
  let endRaw = toDateString(raw.end ?? raw.endTime ?? raw.dtend ?? raw.date).trim();
  let start = startRaw;
  let end = endRaw || startRaw;
  const rawDate = raw.date !== undefined && raw.date !== null ? String(raw.date) : '';
  let date = rawDate ? rawDate.slice(0, 10) : (start ? start.slice(0, 10) : '');
  if (!date) return null;
  if (!start) start = date;
  if (!end) end = start;
  const rawId = raw.id ?? raw.uid;
  const id = typeof rawId === 'string' && rawId.trim()
    ? rawId.trim()
    : `cal:${sha256Hex(stableStringify({ title, date, start, end })).slice(0, 24)}`;
  return { id, title, date, start, end };
}

function calendarDedupeKey(event) {
  return `${String(event.title ?? '').trim().toLowerCase().replace(/\s+/g, ' ')}|${event.date}|${event.start}|${event.end}`;
}

async function syncCalendar(db, cfg, ctx) {
  if (!cfg || cfg.enabled !== true) return newCalendarResult(false);
  const out = newCalendarResult(true);
  const source = cfg.source === undefined ? 'ical' : cfg.source;
  if (source !== 'ical' && source !== 'feishu') {
    out.error = 'calendar.source must be "ical" or "feishu"';
    return out;
  }
  const adapter = cfg.adapter;
  const hasAdapterRead = adapter && (typeof adapter.listEvents === 'function' || typeof adapter.getICalText === 'function');
  const hasStaticIcal = source === 'ical' && typeof cfg.icalText === 'string';
  if (!hasAdapterRead && !hasStaticIcal) {
    out.error = 'calendar adapter requires listEvents or getICalText';
    return out;
  }

  let rawEvents = [];
  try {
    if (source === 'ical' && adapter && typeof adapter.getICalText === 'function') {
      const text = await adapter.getICalText({ source });
      rawEvents = parseICal(text);
    } else if (adapter && typeof adapter.listEvents === 'function') {
      const listed = await adapter.listEvents({ source });
      rawEvents = Array.isArray(listed) ? listed : [];
    } else if (source === 'ical' && typeof cfg.icalText === 'string') {
      rawEvents = parseICal(cfg.icalText);
    } else {
      out.error = 'calendar adapter has no readable method for source';
      return out;
    }
  } catch (error) {
    withTx(db, () => failRetryRaw(db, 'calendar', '__list_events__', 'list_events', { source }, error, ctx.now));
    out.errors += 1;
    out.pendingRetries = countRetries(db, 'calendar');
    return out;
  }

  const normalized = [];
  for (const raw of rawEvents) {
    const event = normalizeCalendarEvent(raw);
    if (event) normalized.push(event);
  }

  const result = withTx(db, () => {
    const { revision, state } = loadStateRow(db);
    const ids = new Set(state.events.filter(event => event && event.id).map(event => String(event.id)));
    const keys = new Set(state.events.filter(event => event && event.title !== undefined).map(calendarDedupeKey));
    let imported = 0;
    let deduped = 0;
    for (const event of normalized) {
      const key = calendarDedupeKey(event);
      if (ids.has(event.id) || keys.has(key)) {
        deduped += 1;
        continue;
      }
      state.events.push({
        id: event.id,
        title: event.title,
        date: event.date,
        start: event.start,
        end: event.end,
      });
      ids.add(event.id);
      keys.add(key);
      imported += 1;
    }
    if (imported > 0) writeStateRow(db, state, revision);
    clearRetryRaw(db, 'calendar', '__list_events__');
    return { imported, deduped };
  });

  out.imported = result.imported;
  out.deduped = result.deduped;
  out.pendingRetries = countRetries(db, 'calendar');
  return out;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function syncOnce(db, config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const now = asIsoNow(cfg.now);
  const ctx = { now };
  const enabled = {
    siyuan: Boolean(cfg.siyuan && cfg.siyuan.enabled === true),
    todoist: Boolean(cfg.todoist && cfg.todoist.enabled === true),
    calendar: Boolean(cfg.calendar && cfg.calendar.enabled === true),
  };
  const disabled = Object.keys(enabled).filter(key => !enabled[key]);

  if (!enabled.siyuan && !enabled.todoist && !enabled.calendar) {
    return {
      now,
      disabled,
      siyuan: newSiYuanResult(false),
      todoist: newTodoistResult(false),
      calendar: newCalendarResult(false),
    };
  }

  ensureSchema(db);

  const results = {
    siyuan: newSiYuanResult(false),
    todoist: newTodoistResult(false),
    calendar: newCalendarResult(false),
  };

  if (enabled.siyuan) {
    try {
      results.siyuan = await syncSiYuan(db, cfg.siyuan, ctx);
    } catch (error) {
      results.siyuan.enabled = true;
      results.siyuan.error = errorMessage(error);
      results.siyuan.pendingRetries = countRetries(db, 'siyuan');
    }
  }
  if (enabled.todoist) {
    try {
      results.todoist = await syncTodoist(db, cfg.todoist, ctx);
    } catch (error) {
      results.todoist.enabled = true;
      results.todoist.error = errorMessage(error);
      results.todoist.pendingRetries = countRetries(db, 'todoist');
    }
  }
  if (enabled.calendar) {
    try {
      results.calendar = await syncCalendar(db, cfg.calendar, ctx);
    } catch (error) {
      results.calendar.enabled = true;
      results.calendar.error = errorMessage(error);
      results.calendar.pendingRetries = countRetries(db, 'calendar');
    }
  }

  return {
    now,
    disabled,
    siyuan: results.siyuan,
    todoist: results.todoist,
    calendar: results.calendar,
  };
}
