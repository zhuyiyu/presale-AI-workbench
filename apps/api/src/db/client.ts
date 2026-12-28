import { readFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export const CORE_TABLE_NAMES = [
  'users',
  'sessions',
  'api_tokens',
  'projects',
  'project_members',
  'tasks',
  'events',
  'notes',
  'document_versions',
  'chat_messages',
  'inbox_suggestions',
  'change_batches',
  'idempotency_keys',
  'audit_logs',
  'user_settings',
  'connector_configs',
  'news_items',
  'news_user_states',
  'learning_days',
  'captures',
  'ai_jobs',
] as const;

export interface OpenDatabaseOptions {
  readOnly?: boolean;
  initSchema?: boolean;
}

/**
 * Opens a Node 22 native node:sqlite DatabaseSync connection with V3 WAL pragmas.
 */
export function openDatabase(
  dbPath: string,
  options: OpenDatabaseOptions = {}
): DatabaseSync {
  const { readOnly = false, initSchema: shouldInit = !readOnly } = options;

  if (!readOnly && dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});

  try {
    if (!readOnly) {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
      `);
      if (shouldInit) {
        initDatabaseSchema(db);
      }
    } else {
      db.exec(`PRAGMA busy_timeout = 5000;`);
    }
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close failure while propagating the original initialization error
    }
    throw err;
  }

  return db;
}

export function initDatabaseSchema(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL);
  ensureTenantColumns(db);
  ensureV31Columns(db);
  ensureSessionColumns(db);
  ensureAiJobsTable(db);
  purgeLegacySensitiveIdempotencyCache(db);
}

const LEGACY_SENSITIVE_IDEMPOTENCY_ACTIONS = ['user.token.create'] as const;

/**
 * Removes legacy idempotency cache rows that could replay one-time secrets.
 * Reports only a count (never cached values) and never touches current non-sensitive entries.
 */
export function purgeLegacySensitiveIdempotencyCache(db: DatabaseSync): number {
  const placeholders = LEGACY_SENSITIVE_IDEMPOTENCY_ACTIONS.map(() => '?').join(', ');
  // Run inside an explicit transaction; any failure rolls back and propagates so database
  // initialization/startup is blocked instead of silently continuing with stale secrets.
  const count = withImmediateTransaction(db, () => {
    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS n FROM idempotency_keys WHERE action_name IN (${placeholders})`
      )
      .get(...LEGACY_SENSITIVE_IDEMPOTENCY_ACTIONS) as { n: number } | undefined;
    const found = Number(countRow?.n ?? 0);
    if (found > 0) {
      db.prepare(
        `DELETE FROM idempotency_keys WHERE action_name IN (${placeholders})`
      ).run(...LEGACY_SENSITIVE_IDEMPOTENCY_ACTIONS);
    }
    return found;
  });
  // Warn only after the transaction has committed successfully.
  if (count > 0) {
    console.warn(
      `[workbench-v3-db] removed ${count} legacy sensitive idempotency cache record(s); rotate affected access keys and keep old backups safe`
    );
  }
  return count;
}

/**
 * Forward-compatible, idempotent V3.1 async AI job table migration.
 * Existing databases upgrade in place with zero data loss; safe to run repeatedly.
 */
export function ensureAiJobsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scope_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'capture_triage', 'review_generate')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
      stage TEXT NOT NULL DEFAULT 'queued',
      detail TEXT NOT NULL DEFAULT '',
      round INTEGER NOT NULL DEFAULT 1,
      user_message_id INTEGER,
      assistant_message_id INTEGER,
      result_json TEXT,
      error_code TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      last_heartbeat_at INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ai_jobs_user_scope_status
      ON ai_jobs(user_id, scope_id, status, started_at DESC);
  `);
}

/**
 * Forward-compatible, idempotent multi-tenant column migration.
 * Existing personal databases upgrade in place with zero data loss.
 */
export function ensureTenantColumns(db: DatabaseSync): void {
  for (const table of ['users', 'projects', 'audit_logs'] as const) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((col) => col.name === 'tenant_id')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default'`);
    }
  }
}

/**
 * Forward-compatible, idempotent V3.1 column migration on tasks.
 * Existing V3.0 databases upgrade in place with zero data loss.
 */
export function ensureV31Columns(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  const existing = new Set(columns.map((c) => c.name));
  const specs: Array<{ name: string; ddl: string }> = [
    { name: 'wait_contact', ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: 'wait_contact_role', ddl: "TEXT NOT NULL DEFAULT 'other'" },
    { name: 'follow_up_count', ddl: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'last_followed_up_at', ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: 'estimated_minutes', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  ];
  for (const spec of specs) {
    if (!existing.has(spec.name)) {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${spec.name} ${spec.ddl}`);
    }
  }
}

/**
 * Forward-compatible session migration: desktop_auth is written only by the trusted
 * standalone desktop handshake. Pre-existing sessions default to 0 (non-desktop).
 */
export function ensureSessionColumns(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
  if (!columns.some((col) => col.name === 'desktop_auth')) {
    db.exec('ALTER TABLE sessions ADD COLUMN desktop_auth INTEGER NOT NULL DEFAULT 0');
  }
}

/**
 * Executes fn inside an exclusive BEGIN IMMEDIATE ... COMMIT SQLite transaction.
 * Rolls back automatically if fn throws.
 */
export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error if connection already aborted transaction
    }
    throw err;
  }
}

export interface CloseDatabaseSafelyResult {
  closed: boolean;
  checkpointed: boolean;
  busy: number | null;
  log: number | null;
  checkpointedPages: number | null;
  error?: string;
}

/**
 * Safely closes a SQLite WAL connection after all background DB work has drained.
 * Temporarily lowers busy_timeout on this connection, attempts a PASSIVE WAL checkpoint
 * without deleting -wal/-shm files, and closes the handle.
 */
export function closeDatabaseSafely(
  db: DatabaseSync,
  options: { busyTimeoutMs?: number } = {}
): CloseDatabaseSafelyResult {
  const busyTimeoutMs = Math.max(0, Math.floor(options.busyTimeoutMs ?? 250));
  let busy: number | null = null;
  let log: number | null = null;
  let checkpointedPages: number | null = null;
  let checkpointed = false;
  let checkpointErr: string | undefined;

  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    if (row) {
      busy = typeof row.busy === 'number' ? row.busy : null;
      log = typeof row.log === 'number' ? row.log : null;
      checkpointedPages = typeof row.checkpointed === 'number' ? row.checkpointed : null;
      checkpointed = busy === 0 && (log === null || checkpointedPages === log);
      if (!checkpointed) {
        console.warn(
          `[workbench-v3-db] WAL passive checkpoint incomplete on shutdown (busy=${busy}, log=${log}, checkpointed=${checkpointedPages}); preserving WAL files`
        );
      }
    }
  } catch (err) {
    checkpointErr = err instanceof Error ? err.message : String(err);
    console.warn(
      '[workbench-v3-db] WAL passive checkpoint failed during shutdown; preserving WAL files:',
      checkpointErr
    );
  }

  try {
    db.close();
    return {
      closed: true,
      checkpointed,
      busy,
      log,
      checkpointedPages,
      ...(checkpointErr ? { error: checkpointErr } : {}),
    };
  } catch (err) {
    const closeErr = err instanceof Error ? err.message : String(err);
    console.error('[workbench-v3-db] db.close failed during shutdown:', closeErr);
    return {
      closed: false,
      checkpointed,
      busy,
      log,
      checkpointedPages,
      error: closeErr,
    };
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
