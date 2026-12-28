import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CORE_TABLE_NAMES, openDatabase } from '../src/db/client.js';

test('V3.1 W0 migration: upgrades legacy V3.0 database in place with zero data loss and idempotency', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v31-mig-'));
  try {
    const dbPath = join(dir, 'legacy-v30.sqlite');
    // 1. Construct a legacy V3.0 database without captures table and without V3.1 task columns
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        module_flags_json TEXT NOT NULL DEFAULT '{}',
        ai_policy_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        client TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT '通用项目',
        stage TEXT NOT NULL DEFAULT '进行中',
        status TEXT NOT NULL DEFAULT 'active',
        priority TEXT NOT NULL DEFAULT '中',
        risk TEXT NOT NULL DEFAULT '低',
        visibility TEXT NOT NULL DEFAULT 'private',
        ai_scope_policy TEXT NOT NULL DEFAULT 'normal',
        modules_json TEXT NOT NULL DEFAULT '[]',
        progress_summary TEXT NOT NULL DEFAULT '',
        next_step TEXT NOT NULL DEFAULT '',
        due_date TEXT NOT NULL DEFAULT '',
        extra_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        module TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT '中',
        due_date TEXT NOT NULL DEFAULT '',
        follow_up_date TEXT NOT NULL DEFAULT '',
        waiting_for TEXT NOT NULL DEFAULT '',
        scheduled_date TEXT NOT NULL DEFAULT '',
        scheduled_start TEXT NOT NULL DEFAULT '',
        scheduled_end TEXT NOT NULL DEFAULT '',
        pinned_top3_date TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        external_ref_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        completed_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
      VALUES ('u1', 'admin', 'Admin', 'hash', 'super_admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO projects (id, owner_id, name, created_at, updated_at)
      VALUES ('p1', 'u1', '旧项目', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO tasks (id, owner_id, project_id, title, status, waiting_for, created_at, updated_at)
      VALUES ('t1', 'u1', 'p1', '存量任务不丢失', 'waiting', '张工反馈', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    legacy.close();

    // 2. Open with V3.1 openDatabase (first run)
    const upgraded = openDatabase(dbPath, { initSchema: true });
    const cols = (upgraded.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
    for (const col of ['wait_contact', 'wait_contact_role', 'follow_up_count', 'last_followed_up_at', 'estimated_minutes']) {
      assert.ok(cols.includes(col), `Expected V3.1 task column ${col}`);
    }
    const tables = (
      upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const expected of CORE_TABLE_NAMES) {
      assert.ok(tables.includes(expected), `Missing table after upgrade: ${expected}`);
    }

    const row = upgraded.prepare('SELECT * FROM tasks WHERE id = ?').get('t1') as Record<string, unknown>;
    assert.equal(row.title, '存量任务不丢失');
    assert.equal(row.waiting_for, '张工反馈');
    assert.equal(row.wait_contact, '');
    assert.equal(row.wait_contact_role, 'other');
    assert.equal(row.follow_up_count, 0);
    assert.equal(row.last_followed_up_at, '');
    assert.equal(row.estimated_minutes, 0);

    const qc = upgraded.prepare('PRAGMA quick_check').get() as { quick_check: string };
    assert.equal(qc.quick_check, 'ok');
    upgraded.close();

    // 3. Re-open again to verify idempotency
    const reopened = openDatabase(dbPath, { initSchema: true });
    const count = reopened.prepare('SELECT COUNT(*) AS cnt FROM tasks').get() as { cnt: number };
    assert.equal(count.cnt, 1);
    const qc2 = reopened.prepare('PRAGMA quick_check').get() as { quick_check: string };
    assert.equal(qc2.quick_check, 'ok');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
