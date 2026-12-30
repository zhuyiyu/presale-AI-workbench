import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiApp } from '../src/app.js';
import {
  createUser,
  createUserApiToken,
  ensureInitialSuperAdmin,
  revokeUserApiToken,
} from '../src/auth/service.js';
import { CORE_TABLE_NAMES, openDatabase } from '../src/db/client.js';
import { DomainError, updateUserRoleOrStatus } from '../src/db/repositories.js';
import type { SseMutationEvent } from '../src/sse/hub.js';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'wb-v3-m0-'));
}

test('DB schema initializes all 21 tables in WAL mode and protects last active super_admin', () => {
  const dir = makeTempDir();
  try {
    const dbPath = join(dir, 'v3.sqlite');
    const db = openDatabase(dbPath, { initSchema: true });

    const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(journal.journal_mode.toLowerCase(), 'wal');

    const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    assert.equal(fk.foreign_keys, 1);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((r) => r.name);

    for (const expected of CORE_TABLE_NAMES) {
      assert.ok(tables.includes(expected), `Missing required table: ${expected}`);
    }
    assert.equal(CORE_TABLE_NAMES.length, 21);

    // Bootstrap writes init-admin.txt with 0600 permissions
    const boot = ensureInitialSuperAdmin(db, { dataDir: dir, env: {} });
    assert.equal(boot.created, true);
    assert.equal(boot.user.role, 'super_admin');
    assert.ok(boot.initPasswordFile);
    if (process.platform === 'win32') {
      // Windows ACLs: current user can read, broad principals are not granted access.
      const acl = execFileSync('icacls', [boot.initPasswordFile!], { encoding: 'utf8' });
      const currentUser = process.env.USERNAME ?? '';
      assert.ok(currentUser && acl.toLowerCase().includes(currentUser.toLowerCase()));
      assert.equal(/Everyone|BUILTIN\\Users/i.test(acl), false);
    } else {
      const mode = statSync(boot.initPasswordFile!).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    assert.match(readFileSync(boot.initPasswordFile!, 'utf8'), /username=admin/);

    // Application-layer protection against disabling or demoting last super_admin
    assert.throws(
      () => updateUserRoleOrStatus(db, boot.user.id, { status: 'disabled' }),
      (err: unknown) => err instanceof DomainError && err.code === 'last_super_admin_protected'
    );
    assert.throws(
      () => updateUserRoleOrStatus(db, boot.user.id, { role: 'admin' }),
      (err: unknown) => err instanceof DomainError && err.code === 'last_super_admin_protected'
    );

    // SQLite trigger-level protection even if someone bypasses repository
    assert.throws(
      () => db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(boot.user.id),
      /LAST_SUPER_ADMIN_PROTECTED/
    );
    assert.throws(
      () => db.prepare('DELETE FROM users WHERE id = ?').run(boot.user.id),
      /LAST_SUPER_ADMIN_PROTECTED/
    );

    // Adding a second super_admin unlocks modifying the first one
    const second = createUser(db, {
      username: 'admin2',
      password: 'Password2!2026',
      role: 'super_admin',
    });
    const demoted = updateUserRoleOrStatus(db, boot.user.id, { role: 'admin' });
    assert.equal(demoted.role, 'admin');
    assert.equal(second.role, 'super_admin');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A1 Dual Auth: Web Cookie + CSRF, Scoped Tokens, Iron Rule 17 CLI Gate, and Standalone Sidecar', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, {
    username: 'boss',
    password: 'StrongPassword!1',
    role: 'super_admin',
  });

  const { app } = createApiApp({
    db,
    bindHost: '127.0.0.1',
    standaloneDesktop: false,
  });

  // 1. Unauthenticated request on 127.0.0.1 is rejected (Iron Rule 17)
  const unauthRes = await app.request('http://127.0.0.1:18097/api/projects');
  assert.equal(unauthRes.status, 401);

  // 2. Web Cookie Login
  const loginRes = await app.request('http://127.0.0.1:18097/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'boss', password: 'StrongPassword!1' }),
  });
  assert.equal(loginRes.status, 200);
  const setCookieHeader = loginRes.headers.get('set-cookie') ?? '';
  assert.match(setCookieHeader, /wb_session=/);
  assert.match(setCookieHeader, /HttpOnly/i);
  assert.match(setCookieHeader, /SameSite=Lax/i);
  const cookiePair = setCookieHeader.split(';')[0]!;
  const loginBody = (await loginRes.json()) as { csrfToken: string };
  assert.ok(loginBody.csrfToken.length > 20);

  // 3. Cookie POST without CSRF or same-origin Origin fails with 403
  const noCsrfRes = await app.request('http://127.0.0.1:18097/api/actions/project.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookiePair },
    body: JSON.stringify({ payload: { name: 'Should Fail' } }),
  });
  assert.equal(noCsrfRes.status, 403);

  // 4. Cookie POST with valid X-CSRF-Token succeeds
  const withCsrfRes = await app.request('http://127.0.0.1:18097/api/actions/project.create', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: cookiePair,
      'x-csrf-token': loginBody.csrfToken,
    },
    body: JSON.stringify({ payload: { name: '核心售前项目' } }),
  });
  assert.equal(withCsrfRes.status, 200);

  // 5. Scoped Token: CLI token without allowDirectWrite returns 403 direct_write_disabled (Iron Rule 17)
  const cliReadOnlyToken = createUserApiToken(db, {
    userId: sa.id,
    name: 'CLI Propose Only',
    scopes: ['agent:apply'],
    allowDirectWrite: false,
  });

  const cliBlocked = await app.request('http://127.0.0.1:18097/api/actions/task.create', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cliReadOnlyToken.plainToken}`,
    },
    body: JSON.stringify({ via: 'cli', payload: { title: 'Blocked Direct Write' } }),
  });
  assert.equal(cliBlocked.status, 403);
  const cliBlockedJson = (await cliBlocked.json()) as { code: string };
  assert.equal(cliBlockedJson.code, 'direct_write_disabled');

  // Same token CAN submit inbox.propose
  const cliPropose = await app.request('http://127.0.0.1:18097/api/actions/inbox.propose', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cliReadOnlyToken.plainToken}`,
    },
    body: JSON.stringify({
      via: 'cli',
      payload: { targetAction: 'task.create', payload: { title: '待确认建议任务' } },
    }),
  });
  assert.equal(cliPropose.status, 200);

  // 6. Scoped Token: widget:rw can create task & toggle status, CANNOT delete task or create project
  const widgetTok = createUserApiToken(db, {
    userId: sa.id,
    name: 'Desktop Widget',
    scopes: ['widget:rw'],
    allowDirectWrite: true,
  });

  const widgetCreateTask = await app.request('http://127.0.0.1:18097/api/actions/task.create', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${widgetTok.plainToken}`,
    },
    body: JSON.stringify({ via: 'widget', payload: { title: '悬浮窗快速待办' } }),
  });
  assert.equal(widgetCreateTask.status, 200);
  const taskId = ((await widgetCreateTask.json()) as { data: { task: { id: string } } }).data.task.id;

  const widgetToggleDone = await app.request('http://127.0.0.1:18097/api/actions/task.update', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${widgetTok.plainToken}`,
    },
    body: JSON.stringify({ via: 'widget', payload: { id: taskId, status: 'done' }, baseVersion: 1 }),
  });
  assert.equal(widgetToggleDone.status, 200);

  const widgetRenameDenied = await app.request('http://127.0.0.1:18097/api/actions/task.update', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${widgetTok.plainToken}`,
    },
    body: JSON.stringify({ via: 'widget', payload: { id: taskId, title: '越权改标题' }, baseVersion: 2 }),
  });
  assert.equal(widgetRenameDenied.status, 403);

  const widgetDeleteDenied = await app.request('http://127.0.0.1:18097/api/actions/task.delete', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${widgetTok.plainToken}`,
    },
    body: JSON.stringify({ via: 'widget', payload: { id: taskId } }),
  });
  assert.equal(widgetDeleteDenied.status, 403);

  const widgetCreateProjDenied = await app.request('http://127.0.0.1:18097/api/actions/project.create', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${widgetTok.plainToken}`,
    },
    body: JSON.stringify({ via: 'widget', payload: { name: 'Forbidden Project' } }),
  });
  assert.equal(widgetCreateProjDenied.status, 403);

  // Revoking token immediately invalidates it
  assert.equal(revokeUserApiToken(db, sa.id, widgetTok.id), true);
  const revokedRes = await app.request('http://127.0.0.1:18097/api/auth/me', {
    headers: { authorization: `Bearer ${widgetTok.plainToken}` },
  });
  assert.equal(revokedRes.status, 401);

  // 7. Standalone Desktop Sidecar auto-bootstrap (loopback + WB_STANDALONE_DESKTOP=1 + handshake only)
  const dbStandalone = openDatabase(':memory:', { initSchema: true });
  const { app: standaloneApp } = createApiApp({
    db: dbStandalone,
    bindHost: '127.0.0.1',
    standaloneDesktop: true,
    standaloneHandshakeSecret: 'desktop-secret-xyz',
  });

  // Missing handshake -> 403
  const noHandshake = await standaloneApp.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
    method: 'POST',
  });
  assert.equal(noHandshake.status, 403);

  // Valid handshake must NOT auto-create a local super_admin on an empty first-use DB
  const emptyBootstrap = await standaloneApp.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
    method: 'POST',
    headers: { 'x-workbench-standalone': 'desktop-secret-xyz' },
  });
  assert.equal(emptyBootstrap.status, 409);
  assert.equal(((await emptyBootstrap.json()) as { code: string }).code, 'standalone_owner_uninitialized');
  assert.equal((dbStandalone.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 0);

  // Approved manual first-use creates owner; valid handshake then issues session cookie
  const firstUse = await standaloneApp.request('http://127.0.0.1:18097/api/auth/bootstrap', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'desktop_owner', password: 'SYNTH-PASS-DESKTOP-7', confirmPassword: 'SYNTH-PASS-DESKTOP-7', via: 'manual' }),
  });
  assert.equal(firstUse.status, 201);
  const okBootstrap = await standaloneApp.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
    method: 'POST',
    headers: { 'x-workbench-standalone': 'desktop-secret-xyz' },
  });
  assert.equal(okBootstrap.status, 200);
  const bootJson = (await okBootstrap.json()) as { ok: boolean; user: { role: string }; standalone: boolean };
  assert.equal(bootJson.ok, true);
  assert.equal(bootJson.user.role, 'super_admin');
  assert.equal(bootJson.standalone, true);

  // If bound to 0.0.0.0, standalone bootstrap is strictly disabled even if flag is true
  const { app: cloudApp } = createApiApp({
    db: dbStandalone,
    bindHost: '0.0.0.0',
    standaloneDesktop: true,
    standaloneHandshakeSecret: 'desktop-secret-xyz',
  });
  const cloudBlocked = await cloudApp.request('http://127.0.0.1:18097/api/auth/standalone-bootstrap', {
    method: 'POST',
    headers: { 'x-workbench-standalone': 'desktop-secret-xyz' },
  });
  assert.equal(cloudBlocked.status, 403);

  db.close();
  dbStandalone.close();
});

test('Action Engine: idempotency, optimistic lock 409, safe undo & drift 409, and scoped SSE broadcast', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const userA = createUser(db, { username: 'alice', password: 'PasswordA!1', role: 'member' });
  const userB = createUser(db, { username: 'bob', password: 'PasswordB!1', role: 'member' });
  const userC = createUser(db, { username: 'charlie', password: 'PasswordC!1', role: 'member' });

  const { actionEngine, sseHub } = createApiApp({ db });

  const eventsA: SseMutationEvent[] = [];
  const eventsB: SseMutationEvent[] = [];
  const eventsC: SseMutationEvent[] = [];
  sseHub.subscribe(userA.id, (e) => eventsA.push(e));
  sseHub.subscribe(userB.id, (e) => eventsB.push(e));
  sseHub.subscribe(userC.id, (e) => eventsC.push(e));

  const actorA = {
    userId: userA.id,
    username: userA.username,
    displayName: userA.displayName,
    role: userA.role,
    status: userA.status,
    moduleFlags: userA.moduleFlags,
    aiPolicy: userA.aiPolicy,
    authType: 'session' as const,
    allowDirectWrite: true,
  };

  // 1. Idempotency replay
  const r1 = actionEngine.execute({
    actionName: 'project.create',
    actor: actorA,
    idempotencyKey: 'idem-proj-001',
    payload: { name: '私有项目 Alpha' },
  });
  const r2 = actionEngine.execute({
    actionName: 'project.create',
    actor: actorA,
    idempotencyKey: 'idem-proj-001',
    payload: { name: '私有项目 Alpha' },
  });
  assert.equal(r1.replayed, undefined);
  assert.equal(r2.replayed, true);
  assert.deepEqual(r2.data, r1.data);
  // SSE only emitted once, and ONLY to Alice (not Bob or Charlie)
  assert.equal(eventsA.length, 1);
  assert.equal(eventsB.length, 0);
  assert.equal(eventsC.length, 0);

  // Reusing same idempotency key with different payload -> 409 idempotency_conflict
  assert.throws(
    () =>
      actionEngine.execute({
        actionName: 'project.create',
        actor: actorA,
        idempotencyKey: 'idem-proj-001',
        payload: { name: 'Different Payload' },
      }),
    (err: unknown) => err instanceof DomainError && err.status === 409 && err.code === 'idempotency_conflict'
  );

  const projectId = (r1.data.project as { id: string }).id;

  // Share project with Bob (not Charlie)
  actionEngine.execute({
    actionName: 'project.share_member',
    actor: actorA,
    payload: { projectId, userId: userB.id, role: 'editor' },
  });

  // Create task under shared project -> both Alice & Bob receive SSE, Charlie receives NONE
  const tCreate = actionEngine.execute({
    actionName: 'task.create',
    actor: actorA,
    payload: { projectId, title: '起草技术方案' },
  });
  const taskId = (tCreate.data.task as { id: string }).id;
  assert.ok(eventsA.some((e) => e.entityId === taskId));
  assert.ok(eventsB.some((e) => e.entityId === taskId));
  assert.equal(eventsC.length, 0);

  // 2. Row-level optimistic lock 409
  const tUpd1 = actionEngine.execute({
    actionName: 'task.update',
    actor: actorA,
    baseVersion: 1,
    payload: { id: taskId, title: '起草技术方案 v2' },
  });
  assert.equal((tUpd1.data.task as { version: number }).version, 2);

  assert.throws(
    () =>
      actionEngine.execute({
        actionName: 'task.update',
        actor: actorA,
        baseVersion: 1,
        payload: { id: taskId, title: 'Stale Write' },
      }),
    (err: unknown) => err instanceof DomainError && err.status === 409 && err.code === 'version_conflict'
  );

  // 3. Safe undo succeeds when no version drift occurred
  assert.ok(tUpd1.batchId);
  const undoOk = actionEngine.execute({
    actionName: 'inbox.undo',
    actor: actorA,
    payload: { batchId: tUpd1.batchId },
  });
  assert.equal(undoOk.ok, true);
  const restoredTask = db.prepare('SELECT title, version FROM tasks WHERE id = ?').get(taskId) as {
    title: string;
    version: number;
  };
  assert.equal(restoredTask.title, '起草技术方案');
  assert.equal(restoredTask.version, 3);

  // 4. Safe undo rejects with 409 if the entity was modified after the batch
  const tUpd2 = actionEngine.execute({
    actionName: 'task.update',
    actor: actorA,
    baseVersion: 3,
    payload: { id: taskId, title: '批次A修改' },
  });
  // Subsequent manual edit advances version from 4 -> 5
  actionEngine.execute({
    actionName: 'task.update',
    actor: actorA,
    baseVersion: 4,
    payload: { id: taskId, title: '后续人工修改' },
  });

  assert.throws(
    () =>
      actionEngine.execute({
        actionName: 'inbox.undo',
        actor: actorA,
        payload: { batchId: tUpd2.batchId },
      }),
    (err: unknown) => err instanceof DomainError && err.status === 409 && err.code === 'version_conflict'
  );
  // Confirm subsequent manual edit was NOT overwritten
  const afterBlockedUndo = db.prepare('SELECT title, version FROM tasks WHERE id = ?').get(taskId) as {
    title: string;
    version: number;
  };
  assert.equal(afterBlockedUndo.title, '后续人工修改');
  assert.equal(afterBlockedUndo.version, 5);

  db.close();
});
