import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  can,
  defaultAiPolicyForRole,
  defaultModuleFlagsForRole,
} from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import type { AuthProvider, WorkbenchExtension } from '../src/extensions/contracts.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { initDatabaseSchema, openDatabase } from '../src/db/client.js';
import type { DbUserRow } from '../src/db/repositories.js';

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

test('Personal architecture: admin routes and admin.* actions return 501 enterprise_edition_required', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'owner',
    password: 'wb-test-owner-pass',
    role: 'super_admin',
  });
  const tok = createUserApiToken(db, {
    userId: owner.id,
    name: 'owner-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app } = createApiApp({ db });

  // Unauthenticated probes are rejected before leaking edition behavior
  const unauthAdmin = await app.request('http://127.0.0.1/api/admin/users');
  assert.equal(unauthAdmin.status, 401);
  assert.equal(((await unauthAdmin.json()) as { error: string }).error, '请先登录');

  // Authenticated admin route is gated with 501
  const adminRes = await app.request('http://127.0.0.1/api/admin/users', {
    headers: { authorization: `Bearer ${tok.plainToken}` },
  });
  assert.equal(adminRes.status, 501);
  const adminBody = (await adminRes.json()) as { ok: boolean; code: string; error: string };
  assert.equal(adminBody.ok, false);
  assert.equal(adminBody.code, 'enterprise_edition_required');
  assert.match(adminBody.error, /个人版/);

  // Admin action is not registered in personal edition -> 501
  const actRes = await app.request('http://127.0.0.1/api/actions/admin.user.set_policy', {
    method: 'POST',
    headers: authHeaders(tok.plainToken),
    body: JSON.stringify({
      via: 'web',
      payload: { userId: owner.id, aiPolicy: { directWrite: true } },
    }),
  });
  assert.equal(actRes.status, 501);
  const actBody = (await actRes.json()) as { ok: boolean; code: string; error: string };
  assert.equal(actBody.code, 'enterprise_edition_required');
  assert.match(actBody.error, /个人版/);

  // Contract listing advertises only currently registered handlers
  const listRes = await app.request('http://127.0.0.1/api/actions', {
    headers: { authorization: `Bearer ${tok.plainToken}` },
  });
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { actions: Array<{ name: string }> };
  assert.ok(listBody.actions.some((a) => a.name === 'user.policy.update_self'));
  assert.equal(listBody.actions.some((a) => a.name.startsWith('admin.')), false);

  db.close();
});

test('Personal architecture: user.policy.update_self persists self flags with hard host safety guards', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'owner',
    password: 'wb-test-owner-pass',
    role: 'super_admin',
  });
  const member = createUser(db, {
    username: 'member1',
    password: 'member-pass-123',
    role: 'member',
  });
  const guest = createUser(db, {
    username: 'guest1',
    password: 'guest-pass-123',
    role: 'guest',
  });
  const tokOwner = createUserApiToken(db, {
    userId: owner.id,
    name: 'owner-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const tokMember = createUserApiToken(db, {
    userId: member.id,
    name: 'member-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const tokMemberWidget = createUserApiToken(db, {
    userId: member.id,
    name: 'member-widget',
    scopes: ['widget:rw'],
    allowDirectWrite: true,
  });
  const tokGuest = createUserApiToken(db, {
    userId: guest.id,
    name: 'guest-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const { app } = createApiApp({ db });

  const postAction = async (token: string, name: string, payload: Record<string, unknown>) => {
    const res = await app.request(`http://127.0.0.1/api/actions/${name}`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ via: 'web', payload }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  // 1. Super_admin owner can toggle module flags and own AI preferences
  const ownerRes = await postAction(tokOwner.plainToken, 'user.policy.update_self', {
    moduleFlags: { news: false, apps: false },
    aiPolicy: { hostMemory: false, hostDocs: true, directWrite: true, chat: true },
  });
  assert.equal(ownerRes.status, 200);
  assert.equal(ownerRes.body.data.user.moduleFlags.news, false);
  assert.equal(ownerRes.body.data.user.moduleFlags.apps, false);
  assert.equal(ownerRes.body.data.user.moduleFlags.calendar, true);
  assert.equal(ownerRes.body.data.user.aiPolicy.hostMemory, false);
  assert.equal(ownerRes.body.data.user.aiPolicy.hostDocs, true);
  assert.equal(ownerRes.body.data.user.aiPolicy.directWrite, true);
  assert.equal(ownerRes.body.data.user.aiPolicy.chat, true);

  const ownerDb = db
    .prepare('SELECT module_flags_json, ai_policy_json FROM users WHERE id = ?')
    .get(owner.id) as { module_flags_json: string; ai_policy_json: string };
  assert.equal(JSON.parse(ownerDb.module_flags_json).news, false);
  assert.equal(JSON.parse(ownerDb.ai_policy_json).hostMemory, false);
  assert.equal(JSON.parse(ownerDb.ai_policy_json).hostDocs, true);
  assert.equal(JSON.parse(ownerDb.ai_policy_json).directWrite, true);

  // 2. Non-super_admin can adjust directWrite/chat/module flags but NEVER hostMemory/hostDocs/dailyLimit/allowedModels
  const memberRes = await postAction(tokMember.plainToken, 'user.policy.update_self', {
    moduleFlags: { calendar: false },
    aiPolicy: {
      hostMemory: true,
      hostDocs: true,
      directWrite: true,
      chat: false,
      dailyLimit: 999,
      allowedModels: ['forbidden-model'],
    },
  });
  assert.equal(memberRes.status, 200);
  const memberUser = memberRes.body.data.user;
  assert.equal(memberUser.moduleFlags.calendar, false);
  assert.equal(memberUser.aiPolicy.hostMemory, false);
  assert.equal(memberUser.aiPolicy.hostDocs, false);
  assert.equal(memberUser.aiPolicy.directWrite, true);
  assert.equal(memberUser.aiPolicy.chat, false);
  assert.equal(memberUser.aiPolicy.dailyLimit, 100);
  assert.deepEqual(memberUser.aiPolicy.allowedModels, []);

  const memberDb = db
    .prepare('SELECT module_flags_json, ai_policy_json FROM users WHERE id = ?')
    .get(member.id) as { module_flags_json: string; ai_policy_json: string };
  assert.equal(JSON.parse(memberDb.module_flags_json).calendar, false);
  assert.equal(JSON.parse(memberDb.ai_policy_json).hostMemory, false);
  assert.equal(JSON.parse(memberDb.ai_policy_json).hostDocs, false);
  assert.equal(JSON.parse(memberDb.ai_policy_json).dailyLimit, 100);
  assert.deepEqual(JSON.parse(memberDb.ai_policy_json).allowedModels, []);

  // 3. Restricted token and guest are denied
  const restrictedRes = await postAction(tokMemberWidget.plainToken, 'user.policy.update_self', {
    moduleFlags: { apps: false },
  });
  assert.equal(restrictedRes.status, 403);
  assert.equal(restrictedRes.body.error, '当前账号无权执行此操作');

  const guestRes = await postAction(tokGuest.plainToken, 'user.policy.update_self', {
    moduleFlags: { apps: true },
  });
  assert.equal(guestRes.status, 403);
  assert.equal(guestRes.body.error, '当前账号无权执行此操作');

  // 4. Personal self-audit returns only the current actor's own logs
  const selfAuditRes = await app.request('http://127.0.0.1/api/audit/self?limit=10', {
    headers: { authorization: `Bearer ${tokOwner.plainToken}` },
  });
  assert.equal(selfAuditRes.status, 200);
  const selfAuditBody = (await selfAuditRes.json()) as {
    ok: boolean;
    logs: Array<{ actor_id: string; action_name: string }>;
  };
  assert.equal(selfAuditBody.ok, true);
  assert.ok(selfAuditBody.logs.length >= 1);
  assert.ok(selfAuditBody.logs.every((l) => l.actor_id === owner.id));
  assert.ok(selfAuditBody.logs.some((l) => l.action_name === 'user.policy.update_self'));

  db.close();
});

test('Personal architecture: /api/auth/me capabilities and /api/auth/mode across editions', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'owner',
    password: 'wb-test-owner-pass',
    role: 'super_admin',
  });
  const member = createUser(db, {
    username: 'member1',
    password: 'member-pass-123',
    role: 'member',
  });
  const guest = createUser(db, {
    username: 'guest1',
    password: 'guest-pass-123',
    role: 'guest',
  });
  const tokOwnerFull = createUserApiToken(db, {
    userId: owner.id,
    name: 'owner-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const tokOwnerWidget = createUserApiToken(db, {
    userId: owner.id,
    name: 'owner-widget',
    scopes: ['widget:rw'],
    allowDirectWrite: true,
  });
  const tokMemberFull = createUserApiToken(db, {
    userId: member.id,
    name: 'member-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const tokGuestFull = createUserApiToken(db, {
    userId: guest.id,
    name: 'guest-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  const personal = createApiApp({ db, edition: 'personal' });
  const enterprise = createApiApp({ db, edition: 'enterprise' });

  // Edition mode endpoints are public
  const personalMode = await personal.app.request('http://127.0.0.1/api/auth/mode');
  assert.equal(personalMode.status, 200);
  assert.deepEqual(await personalMode.json(), { ok: true, edition: 'personal' });
  const enterpriseMode = await enterprise.app.request('http://127.0.0.1/api/auth/mode');
  assert.equal(enterpriseMode.status, 200);
  assert.deepEqual(await enterpriseMode.json(), { ok: true, edition: 'enterprise' });

  // Unauthenticated /me returns 401 with edition + Chinese error
  const unauthMe = await personal.app.request('http://127.0.0.1/api/auth/me');
  assert.equal(unauthMe.status, 401);
  const unauthMeBody = (await unauthMe.json()) as {
    ok: boolean;
    code: string;
    error: string;
    edition: string;
  };
  assert.equal(unauthMeBody.ok, false);
  assert.equal(unauthMeBody.error, '请先登录');
  assert.equal(unauthMeBody.edition, 'personal');

  const getMe = async (
    app: typeof personal.app,
    token: string
  ): Promise<Record<string, any>> => {
    const res = await app.request('http://127.0.0.1/api/auth/me', {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    return (await res.json()) as Record<string, any>;
  };

  // Personal capabilities
  const pOwner = await getMe(personal.app, tokOwnerFull.plainToken);
  assert.equal(pOwner.edition, 'personal');
  assert.equal(pOwner.features.enterpriseAdmin, false);
  assert.deepEqual(pOwner.capabilities, {
    hostMemory: true,
    hostDocs: true,
    directWrite: true,
    manageAccounts: false,
    shareProjects: false,
    viewAuditLogs: false,
  });
  assert.equal(pOwner.actor.tenantId, 'default');

  const pWidget = await getMe(personal.app, tokOwnerWidget.plainToken);
  assert.deepEqual(pWidget.capabilities, {
    hostMemory: false,
    hostDocs: false,
    directWrite: false,
    manageAccounts: false,
    shareProjects: false,
    viewAuditLogs: false,
  });

  const pMember = await getMe(personal.app, tokMemberFull.plainToken);
  assert.deepEqual(pMember.capabilities, {
    hostMemory: false,
    hostDocs: false,
    directWrite: true,
    manageAccounts: false,
    shareProjects: false,
    viewAuditLogs: false,
  });

  // Enterprise capabilities
  const eOwner = await getMe(enterprise.app, tokOwnerFull.plainToken);
  assert.equal(eOwner.edition, 'enterprise');
  assert.equal(eOwner.features.enterpriseAdmin, true);
  assert.deepEqual(eOwner.capabilities, {
    hostMemory: true,
    hostDocs: true,
    directWrite: true,
    manageAccounts: true,
    shareProjects: true,
    viewAuditLogs: true,
  });

  const eMember = await getMe(enterprise.app, tokMemberFull.plainToken);
  assert.deepEqual(eMember.capabilities, {
    hostMemory: false,
    hostDocs: false,
    directWrite: true,
    manageAccounts: false,
    shareProjects: true,
    viewAuditLogs: false,
  });

  const eGuest = await getMe(enterprise.app, tokGuestFull.plainToken);
  assert.deepEqual(eGuest.capabilities, {
    hostMemory: false,
    hostDocs: false,
    directWrite: false,
    manageAccounts: false,
    shareProjects: false,
    viewAuditLogs: false,
  });

  db.close();
});

test('Personal architecture: single-password login for default owner and Chinese auth errors', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'owner',
    password: 'wb-test-owner-pass',
    role: 'super_admin',
  });
  createUser(db, {
    username: 'second',
    password: 'second-pass-123',
    role: 'super_admin',
  });

  const personal = createApiApp({ db, edition: 'personal' });
  const enterprise = createApiApp({ db, edition: 'enterprise' });

  // 1. Personal login without username authenticates the earliest active super_admin
  const loginRes = await personal.app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'wb-test-owner-pass' }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = (await loginRes.json()) as {
    ok: boolean;
    user: { id: string; username: string };
    csrfToken: string;
  };
  assert.equal(loginBody.ok, true);
  assert.equal(loginBody.user.id, owner.id);
  assert.equal(loginBody.user.username, 'owner');
  assert.ok(loginBody.csrfToken.length > 20);
  const cookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  assert.match(cookiePair, /^wb_session=/);

  // Session can read /me with capabilities
  const meRes = await personal.app.request('http://127.0.0.1/api/auth/me', {
    headers: { cookie: cookiePair },
  });
  assert.equal(meRes.status, 200);
  const meBody = (await meRes.json()) as {
    ok: boolean;
    csrfToken: string;
    capabilities: { hostMemory: boolean };
    actor: { tenantId: string };
  };
  assert.equal(meBody.ok, true);
  assert.equal(meBody.csrfToken, loginBody.csrfToken);
  assert.equal(meBody.capabilities.hostMemory, true);
  assert.equal(meBody.actor.tenantId, 'default');

  // 2. Wrong password returns Chinese error
  const wrongRes = await personal.app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-password' }),
  });
  assert.equal(wrongRes.status, 401);
  const wrongBody = (await wrongRes.json()) as { ok: boolean; error: string };
  assert.equal(wrongBody.ok, false);
  assert.equal(wrongBody.error, '用户名或密码不正确');

  // 3. Missing password in personal says 请输入密码
  const missingRes = await personal.app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missingRes.status, 400);
  assert.equal(((await missingRes.json()) as { error: string }).error, '请输入密码');

  // 4. Enterprise requires username explicitly
  const entNoUser = await enterprise.app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'wb-test-owner-pass' }),
  });
  assert.equal(entNoUser.status, 400);
  assert.equal(((await entNoUser.json()) as { error: string }).error, '请输入用户名和密码');

  const entWithUser = await enterprise.app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'wb-test-owner-pass' }),
  });
  assert.equal(entWithUser.status, 200);

  // 5. Middleware errors are Chinese
  const badTokenRes = await personal.app.request('http://127.0.0.1/api/projects', {
    headers: { authorization: 'Bearer wba_invalid_token' },
  });
  assert.equal(badTokenRes.status, 401);
  assert.equal(((await badTokenRes.json()) as { error: string }).error, '访问密钥无效或已停用');

  const badSessionRes = await personal.app.request('http://127.0.0.1/api/projects', {
    headers: { cookie: 'wb_session=not-a-real-session' },
  });
  assert.equal(badSessionRes.status, 401);
  assert.equal(
    ((await badSessionRes.json()) as { error: string }).error,
    '登录状态已失效，请重新登录'
  );

  const noCsrfRes = await personal.app.request(
    'http://127.0.0.1/api/actions/user.policy.update_self',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ via: 'web', payload: { moduleFlags: { apps: false } } }),
    }
  );
  assert.equal(noCsrfRes.status, 403);
  assert.equal(
    ((await noCsrfRes.json()) as { error: string }).error,
    '安全校验未通过，请刷新页面后重试'
  );

  db.close();
});

test('Personal architecture: tenant_id columns exist on fresh DB and legacy DB upgrades without data loss', () => {
  // Fresh DB
  const fresh = openDatabase(':memory:', { initSchema: true });
  for (const table of ['users', 'projects', 'audit_logs']) {
    assert.ok(tableColumns(fresh, table).includes('tenant_id'), `${table} missing tenant_id`);
  }
  const user = createUser(fresh, {
    username: 'tenant_owner',
    password: 'tenant-pass-123',
    role: 'super_admin',
  });
  const userRow = fresh.prepare('SELECT tenant_id FROM users WHERE id = ?').get(user.id) as {
    tenant_id: string;
  };
  assert.equal(userRow.tenant_id, 'default');
  fresh.close();

  // Legacy DB created before tenant_id existed
  const legacy = new DatabaseSync(':memory:');
  legacy.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('super_admin', 'admin', 'member', 'guest')),
      status TEXT NOT NULL DEFAULT 'active',
      module_flags_json TEXT NOT NULL DEFAULT '{"calendar":true,"news":true,"learning":true,"apps":true}',
      ai_policy_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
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
    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      via TEXT NOT NULL,
      action_name TEXT NOT NULL,
      target_type TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL DEFAULT '',
      ok INTEGER NOT NULL DEFAULT 1,
      summary_zh TEXT NOT NULL DEFAULT '',
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    INSERT INTO users (
      id, username, display_name, password_hash, role, status,
      module_flags_json, ai_policy_json, created_at, updated_at
    ) VALUES ('u_legacy', 'legacy', '旧用户', 'hash', 'super_admin', 'active', '{}', '{}', '2026-01-01', '2026-01-01');
    INSERT INTO projects (
      id, owner_id, name, client, type, stage, status, priority, risk,
      visibility, ai_scope_policy, modules_json, progress_summary, next_step,
      due_date, extra_json, version, created_at, updated_at
    ) VALUES ('p_legacy', 'u_legacy', '旧项目', '', '通用项目', '进行中', 'active', '中', '低', 'private', 'normal', '[]', '', '', '', '{}', 1, '2026-01-01', '2026-01-01');
    INSERT INTO audit_logs (actor_id, via, action_name, target_type, target_id, ok, summary_zh, detail_json, created_at)
    VALUES ('u_legacy', 'web', 'project.create', 'project', 'p_legacy', 1, '旧审计', '{}', '2026-01-01');
  `);

  initDatabaseSchema(legacy);
  for (const table of ['users', 'projects', 'audit_logs']) {
    assert.ok(
      tableColumns(legacy, table).includes('tenant_id'),
      `legacy ${table} missing tenant_id after migration`
    );
  }
  assert.equal(
    (legacy.prepare('SELECT tenant_id FROM users WHERE id = ?').get('u_legacy') as { tenant_id: string })
      .tenant_id,
    'default'
  );
  assert.equal(
    (legacy.prepare('SELECT tenant_id FROM projects WHERE id = ?').get('p_legacy') as { tenant_id: string })
      .tenant_id,
    'default'
  );
  assert.equal(
    (legacy.prepare('SELECT tenant_id FROM audit_logs WHERE id = 1').get() as { tenant_id: string })
      .tenant_id,
    'default'
  );
  assert.equal(
    (legacy.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n,
    1
  );

  // Idempotent second init does not throw or duplicate columns
  initDatabaseSchema(legacy);
  assert.equal(tableColumns(legacy, 'users').filter((c) => c === 'tenant_id').length, 1);
  legacy.close();
});

test('Personal architecture: extension routes/actions, AI quota guard, policy evaluator and AuthProvider injection', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, {
    username: 'owner',
    password: 'wb-test-owner-pass',
    role: 'super_admin',
  });
  const member = createUser(db, {
    username: 'member1',
    password: 'member-pass-123',
    role: 'member',
  });
  const tokOwner = createUserApiToken(db, {
    userId: owner.id,
    name: 'owner-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });
  const tokMember = createUserApiToken(db, {
    userId: member.id,
    name: 'member-full',
    scopes: ['full'],
    allowDirectWrite: true,
  });

  // 1. Custom WorkbenchExtension: route + action handler override
  let customActionCalled = false;
  const customExtension: WorkbenchExtension = {
    id: 'custom-demo',
    edition: 'all',
    registerRoutes(ctx) {
      ctx.app.get('/api/custom/ping', (c) => c.json({ ok: true, pong: 'custom-extension' }));
    },
    actionHandlers: {
      'user.settings.update': (ctx) => {
        customActionCalled = true;
        return {
          data: { customHandler: true, actorId: ctx.actor.userId },
          entityType: 'settings',
          entityId: 'custom-extension',
          projectId: null,
          summaryZh: '自定义扩展处理器',
          entries: [],
          recipients: [ctx.actor.userId],
          recordChangeBatch: false,
        };
      },
    },
  };

  // 2. Custom AiQuotaGuard denies chat requests with 429
  let quotaChecked = false;
  const quotaGuard = {
    check: () => {
      quotaChecked = true;
      return { allowed: false, reason: '今日 AI 额度已用完' };
    },
  };

  const { app } = createApiApp({
    db,
    extensions: [customExtension],
    quotaGuard,
  });

  const pingRes = await app.request('http://127.0.0.1/api/custom/ping');
  assert.equal(pingRes.status, 200);
  assert.deepEqual(await pingRes.json(), { ok: true, pong: 'custom-extension' });

  const customActionRes = await app.request('http://127.0.0.1/api/actions/user.settings.update', {
    method: 'POST',
    headers: authHeaders(tokOwner.plainToken),
    body: JSON.stringify({ via: 'web', payload: { key: 'theme', value: 'dark' } }),
  });
  assert.equal(customActionRes.status, 200);
  const customActionBody = (await customActionRes.json()) as {
    data: { customHandler: boolean; actorId: string };
  };
  assert.equal(customActionCalled, true);
  assert.equal(customActionBody.data.customHandler, true);
  assert.equal(customActionBody.data.actorId, owner.id);

  const chatRes = await app.request('http://127.0.0.1/api/ai/chat', {
    method: 'POST',
    headers: authHeaders(tokOwner.plainToken),
    body: JSON.stringify({ scopeId: 'global', message: '你好' }),
  });
  assert.equal(chatRes.status, 429);
  const chatBody = (await chatRes.json()) as { ok: boolean; code: string; error: string };
  assert.equal(chatBody.ok, false);
  assert.equal(chatBody.code, 'quota_exceeded');
  assert.equal(chatBody.error, '今日 AI 额度已用完');
  assert.equal(quotaChecked, true);

  // 3. Injected PolicyEvaluator is respected by action handlers (via ctx.assertCan)
  const policyEvaluator = {
    can: (
      actor: Parameters<typeof can>[0],
      permission: Parameters<typeof can>[1],
      ctx?: Parameters<typeof can>[2]
    ) => {
      if (actor?.role === 'member' && permission === 'project.create') return false;
      return can(actor, permission, ctx);
    },
  };
  const { app: policyApp } = createApiApp({ db, policyEvaluator });

  const memberDenied = await policyApp.request('http://127.0.0.1/api/actions/project.create', {
    method: 'POST',
    headers: authHeaders(tokMember.plainToken),
    body: JSON.stringify({ via: 'web', payload: { name: '被策略拒绝的项目' } }),
  });
  assert.equal(memberDenied.status, 403);
  assert.equal(
    ((await memberDenied.json()) as { error: string }).error,
    '当前账号无权执行此操作'
  );

  const ownerAllowed = await policyApp.request('http://127.0.0.1/api/actions/project.create', {
    method: 'POST',
    headers: authHeaders(tokOwner.plainToken),
    body: JSON.stringify({ via: 'web', payload: { name: '策略放行项目' } }),
  });
  assert.equal(ownerAllowed.status, 200);

  // 4. Injected AuthProvider authenticates custom header
  const headerProvider: AuthProvider = {
    name: 'test-header-auth',
    authenticate: (c, authDb) => {
      if (c.req.header('x-test-auth') !== 'ok') return null;
      const row = authDb
        .prepare('SELECT * FROM users WHERE id = ?')
        .get(owner.id) as DbUserRow | undefined;
      if (!row) return null;
      return {
        actor: {
          userId: row.id,
          username: row.username,
          displayName: row.display_name,
          role: row.role,
          status: row.status,
          moduleFlags: defaultModuleFlagsForRole(row.role),
          aiPolicy: defaultAiPolicyForRole(row.role),
          authType: 'session',
          allowDirectWrite: true,
          tenantId: row.tenant_id ?? 'default',
        },
      };
    },
  };
  const { app: providerApp } = createApiApp({ db, authProviders: [headerProvider] });

  const providerOk = await providerApp.request('http://127.0.0.1/api/projects', {
    headers: { 'x-test-auth': 'ok' },
  });
  assert.equal(providerOk.status, 200);
  const providerUnauth = await providerApp.request('http://127.0.0.1/api/projects');
  assert.equal(providerUnauth.status, 401);

  db.close();
});
