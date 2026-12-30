import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createApiApp } from '../src/app.js';
import { startServer } from '../src/index.js';
import {
  STANDALONE_OWNER_BINDING_KEY,
  createUser,
  ensureInitialSuperAdmin,
  resolveStandaloneOwner,
} from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { migrateV2ToV3 } from '../src/db/migrate-v2-to-v3.js';

const MIGRATE_PW = 'SYNTH-MIGRATE-OWNER-PASS-1234';
const SECOND_ADMIN_PW = 'SYNTH-SECOND-ADMIN-PASS-1234';
const MEMBER_PW = 'SYNTH-REGULAR-MEMBER-PASS-1234';
const RELAY_INSTANCE_ID = 'inst_migrate_owner_0001';

function makeV2Source(dir: string): string {
  const srcPath = join(dir, 'source-v2.sqlite');
  const src = new DatabaseSync(srcPath);
  src.exec(`
    CREATE TABLE app_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, data TEXT NOT NULL);
  `);
  const state = {
    revision: 3,
    projects: [
      {
        id: 'p_private_migrated',
        name: '迁移私密隔离项目',
        type: '技术标书撰写',
        stage: '执行中',
        status: 'active',
        aiScopePolicy: { excludeFromGlobalAi: true, forbidCrossProject: true },
      },
      {
        id: 'p_normal_migrated',
        name: '迁移普通项目',
        type: '专项咨询',
        stage: '执行中',
        status: 'active',
      },
    ],
    tasks: [
      { id: 't_migrated_1', projectId: 'p_normal_migrated', title: '迁移任务一', status: 'todo' },
    ],
    events: [],
    notes: [],
    inbox: [],
    settings: {},
  };
  src.prepare('INSERT INTO app_state (id, revision, data) VALUES (1, 3, ?)').run(JSON.stringify(state));
  src.close();
  return srcPath;
}

async function withEnv(
  env: Record<string, string | undefined>,
  fn: () => Promise<void>
): Promise<void> {
  const prev = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in prev)) delete process.env[k];
    }
    Object.assign(process.env, prev);
  }
}

async function login(
  app: ReturnType<typeof createApiApp>['app'],
  username: string,
  password: string
): Promise<string> {
  const res = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `login failed: ${text}`);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  assert.ok(cookie.length > 0, 'expected session cookie');
  return cookie;
}

function registerRelay11(bridge: ReturnType<typeof createApiApp>['relayBridge']): void {
  bridge.updateCatalog({
    protocolVersion: '1.1',
    instanceId: RELAY_INSTANCE_ID,
    headerInstanceId: RELAY_INSTANCE_ID,
    capabilities: { memory: true, hostDocs: true, structuredOutput: false },
    defaultModel: 'migrated-model',
    models: [{ id: 'migrated-model', label: 'Migrated Model' }],
    agent: { name: 'Migrated Worker', driver: 'fixture', version: '1.1.0' },
  });
}

type ModelsBody = {
  features: {
    memory: { supported: boolean; eligible: boolean; effective: boolean; reason: string };
    hostDocs: { supported: boolean; eligible: boolean; effective: boolean; reason: string };
  };
  canHostMemory: boolean;
  canHostDocs: boolean;
};

test('migrate-v2-to-v3 binds sole super_admin owner and Relay 1.1 eligibility matches auth while non-owners stay not_owner', async () => {
  await withEnv({ WB_RELAY_OWNER_USER_ID: undefined }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-v3-relay-migrate-'));
    try {
      const sourceDbPath = makeV2Source(dir);
      const targetDbPath = join(dir, 'target-v3.sqlite');
      const report = migrateV2ToV3({
        sourceDbPath,
        targetDbPath,
        adminUsername: 'admin',
        adminPassword: MIGRATE_PW,
      });
      assert.equal(report.ok, true, `migration mismatches: ${report.mismatches.join('; ')}`);
      assert.equal(report.ownerUserId, 'usr_super_admin_01');
      assert.equal(report.ownerUsername, 'admin');

      const db = openDatabase(targetDbPath, { initSchema: true });
      const bindingRows = db
        .prepare('SELECT user_id, value_json FROM user_settings WHERE setting_key = ?')
        .all(STANDALONE_OWNER_BINDING_KEY) as Array<{ user_id: string; value_json: string }>;
      assert.equal(bindingRows.length, 1);
      assert.equal(bindingRows[0]?.user_id, 'usr_super_admin_01');
      assert.equal(JSON.parse(bindingRows[0]!.value_json).ownerUserId, 'usr_super_admin_01');

      const isoProject = db
        .prepare('SELECT ai_scope_policy FROM projects WHERE id = ?')
        .get('p_private_migrated') as { ai_scope_policy: string };
      assert.equal(isoProject.ai_scope_policy, 'isolated');
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n,
        1
      );

      createUser(db, {
        username: 'second-admin',
        password: SECOND_ADMIN_PW,
        role: 'super_admin',
        aiPolicy: { hostMemory: true, hostDocs: true },
      });
      createUser(db, {
        username: 'regular-member',
        password: MEMBER_PW,
        role: 'member',
      });

      const { app, relayBridge } = createApiApp({ db });
      try {
        registerRelay11(relayBridge);

        const ownerCookie = await login(app, 'admin', MIGRATE_PW);
        const ownerMeRes = await app.request('http://127.0.0.1/api/auth/me', {
          headers: { cookie: ownerCookie },
        });
        assert.equal(ownerMeRes.status, 200);
        const ownerMe = (await ownerMeRes.json()) as {
          actor: { userId: string; role: string };
          capabilities: { hostMemory: boolean; hostDocs: boolean };
        };
        assert.equal(ownerMe.actor.userId, 'usr_super_admin_01');
        assert.equal(ownerMe.actor.role, 'super_admin');
        assert.equal(ownerMe.capabilities.hostMemory, true);
        assert.equal(ownerMe.capabilities.hostDocs, true);

        const ownerModelsRes = await app.request('http://127.0.0.1/api/ai/models', {
          headers: { cookie: ownerCookie },
        });
        assert.equal(ownerModelsRes.status, 200);
        const ownerModels = (await ownerModelsRes.json()) as ModelsBody;
        for (const feature of [ownerModels.features.memory, ownerModels.features.hostDocs]) {
          assert.equal(feature.supported, true);
          assert.equal(feature.eligible, true);
          assert.equal(feature.effective, true);
          assert.equal(feature.reason, 'ok');
        }
        assert.equal(ownerModels.canHostMemory, true);
        assert.equal(ownerModels.canHostDocs, true);

        const secondAdminCookie = await login(app, 'second-admin', SECOND_ADMIN_PW);
        const secondAdminModels = (await (
          await app.request('http://127.0.0.1/api/ai/models', {
            headers: { cookie: secondAdminCookie },
          })
        ).json()) as ModelsBody;
        assert.equal(secondAdminModels.features.memory.supported, true);
        assert.equal(secondAdminModels.features.memory.eligible, false);
        assert.equal(secondAdminModels.features.memory.effective, false);
        assert.equal(secondAdminModels.features.memory.reason, 'not_owner');
        assert.equal(secondAdminModels.features.hostDocs.reason, 'not_owner');
        assert.equal(secondAdminModels.canHostMemory, false);
        assert.equal(secondAdminModels.canHostDocs, false);

        const memberCookie = await login(app, 'regular-member', MEMBER_PW);
        const memberModels = (await (
          await app.request('http://127.0.0.1/api/ai/models', {
            headers: { cookie: memberCookie },
          })
        ).json()) as ModelsBody;
        assert.equal(memberModels.features.memory.eligible, false);
        assert.equal(memberModels.features.memory.effective, false);
        assert.equal(memberModels.features.memory.reason, 'not_owner');
        assert.equal(memberModels.features.hostDocs.reason, 'not_owner');
      } finally {
        await relayBridge.close();
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('existing migrated DB with unbound sole super_admin backfills owner binding on restart without losing data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v3-relay-backfill-'));
  try {
    const sourceDbPath = makeV2Source(dir);
    const targetDbPath = join(dir, 'legacy-migrated.sqlite');
    const report = migrateV2ToV3({
      sourceDbPath,
      targetDbPath,
      adminUsername: 'admin',
      adminPassword: MIGRATE_PW,
    });
    assert.equal(report.ok, true);

    // Simulate an already-migrated database produced before owner binding was persisted.
    const pre = openDatabase(targetDbPath, { initSchema: true });
    pre.prepare('DELETE FROM user_settings WHERE setting_key = ?').run(STANDALONE_OWNER_BINDING_KEY);
    pre.close();

    await withEnv(
      {
        WB_HOST: '127.0.0.1',
        WB_PORT: '0',
        WB_DB_PATH: targetDbPath,
        WB_STANDALONE_DESKTOP: '0',
        WB_STANDALONE_SECRET: undefined,
        WB_STANDALONE_CONTROL_SECRET: undefined,
        WB_NEWS_DELIVERY: 'disabled',
        WB_DISABLE_PATROL: '1',
        WB_DEPLOYER_CODE: undefined,
        WB_DEPLOYER_CODE_FILE: undefined,
        WB_INIT_ADMIN_USER: undefined,
        WB_INIT_ADMIN_PASSWORD_FILE: undefined,
        WB_RELAY_OWNER_USER_ID: undefined,
      },
      async () => {
        const started = startServer();
        try {
          if (!started.server.listening) await once(started.server, 'listening');
          const bindingRows = started.db
            .prepare('SELECT user_id, value_json FROM user_settings WHERE setting_key = ?')
            .all(STANDALONE_OWNER_BINDING_KEY) as Array<{ user_id: string; value_json: string }>;
          assert.equal(bindingRows.length, 1);
          assert.equal(bindingRows[0]?.user_id, 'usr_super_admin_01');
          assert.equal(
            JSON.parse(bindingRows[0]!.value_json).ownerUserId,
            'usr_super_admin_01'
          );
          assert.equal(
            (started.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n,
            1
          );
          assert.equal(
            (started.db.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n,
            2
          );
          assert.equal(
            (started.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n,
            1
          );
        } finally {
          await started.shutdown();
        }
      }
    );

    // Reopen the restarted database and confirm Relay 1.1 recognizes the backfilled owner.
    await withEnv({ WB_RELAY_OWNER_USER_ID: undefined }, async () => {
      const db = openDatabase(targetDbPath, { initSchema: true });
      const { app, relayBridge } = createApiApp({ db });
      try {
        registerRelay11(relayBridge);
        const ownerCookie = await login(app, 'admin', MIGRATE_PW);
        const models = (await (
          await app.request('http://127.0.0.1/api/ai/models', {
            headers: { cookie: ownerCookie },
          })
        ).json()) as ModelsBody;
        assert.equal(models.features.memory.supported, true);
        assert.equal(models.features.memory.eligible, true);
        assert.equal(models.features.memory.effective, true);
        assert.equal(models.features.memory.reason, 'ok');
        assert.equal(models.features.hostDocs.eligible, true);
        assert.equal(models.features.hostDocs.effective, true);
        assert.equal(models.canHostMemory, true);
        assert.equal(models.canHostDocs, true);
      } finally {
        await relayBridge.close();
        db.close();
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type OwnerBindingSnapshot = {
  userId: string;
  ownerUserId: string;
  boundAt: string;
  valueJson: string;
  updatedAt: string;
};

function readOwnerBindingSnapshot(db: ReturnType<typeof openDatabase>): OwnerBindingSnapshot[] {
  const rows = db
    .prepare('SELECT user_id, value_json, updated_at FROM user_settings WHERE setting_key = ?')
    .all(STANDALONE_OWNER_BINDING_KEY) as Array<{
    user_id: string;
    value_json: string;
    updated_at: string;
  }>;
  return rows.map((r) => {
    const parsed = JSON.parse(r.value_json) as { ownerUserId?: unknown; boundAt?: unknown };
    return {
      userId: r.user_id,
      ownerUserId: String(parsed.ownerUserId),
      boundAt: String(parsed.boundAt),
      valueJson: r.value_json,
      updatedAt: r.updated_at,
    };
  });
}

test('same V2 source migrated repeatedly preserves owner_binding userId, boundAt and updated_at verbatim', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v3-migrate-binding-idem-'));
  try {
    const sourceDbPath = makeV2Source(dir);
    const targetDbPath = join(dir, 'idempotent-target.sqlite');
    const r1 = migrateV2ToV3({
      sourceDbPath,
      targetDbPath,
      adminUsername: 'admin',
      adminPassword: MIGRATE_PW,
    });
    assert.equal(r1.ok, true);

    const db1 = openDatabase(targetDbPath, { initSchema: false });
    const firstSnapshot = readOwnerBindingSnapshot(db1);
    db1.close();
    assert.equal(firstSnapshot.length, 1);
    assert.equal(firstSnapshot[0]?.userId, 'usr_super_admin_01');
    assert.equal(firstSnapshot[0]?.ownerUserId, 'usr_super_admin_01');
    assert.ok(firstSnapshot[0]?.boundAt);
    assert.ok(firstSnapshot[0]?.updatedAt);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const r2 = migrateV2ToV3({
      sourceDbPath,
      targetDbPath,
      adminUsername: 'admin',
      adminPassword: MIGRATE_PW,
    });
    assert.equal(r2.ok, true);

    const db2 = openDatabase(targetDbPath, { initSchema: false });
    const secondSnapshot = readOwnerBindingSnapshot(db2);
    // Add a local-only task so the next migration fails task count reconciliation.
    db2
      .prepare('INSERT INTO tasks (id, owner_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('t_local_extra_after_migrate', r1.ownerUserId, '本地额外任务', new Date().toISOString(), new Date().toISOString());
    db2.close();
    assert.deepEqual(secondSnapshot, firstSnapshot);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const r3 = migrateV2ToV3({
      sourceDbPath,
      targetDbPath,
      adminUsername: 'admin',
      adminPassword: MIGRATE_PW,
    });
    assert.equal(r3.ok, false, 'extra local task must trigger reconciliation mismatch');
    assert.ok(r3.mismatches.some((m) => m.includes('tasks')));

    const db3 = openDatabase(targetDbPath, { readOnly: true });
    const afterFailedRun = readOwnerBindingSnapshot(db3);
    db3.close();
    assert.deepEqual(afterFailedRun, firstSnapshot);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto owner backfill never creates admin on empty DB and never binds disabled, ambiguous or ordinary users', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    assert.equal(resolveStandaloneOwner(db, { autoBindUnique: true }).status, 'none');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 0);
    assert.deepEqual(readOwnerBindingSnapshot(db), []);

    createUser(db, { username: 'only-member', password: MEMBER_PW, role: 'member' });
    assert.equal(resolveStandaloneOwner(db, { autoBindUnique: true }).status, 'none');
    assert.deepEqual(readOwnerBindingSnapshot(db), []);

    const disabledAdmin = createUser(db, {
      username: 'disabled-super',
      password: SECOND_ADMIN_PW,
      role: 'super_admin',
    });
    db.exec('DROP TRIGGER IF EXISTS trg_protect_last_super_admin_update');
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(disabledAdmin.id);
    assert.equal(resolveStandaloneOwner(db, { autoBindUnique: true }).status, 'none');
    assert.deepEqual(readOwnerBindingSnapshot(db), []);

    const activeA = createUser(db, {
      username: 'active-super-a',
      password: SECOND_ADMIN_PW,
      role: 'super_admin',
    });
    const activeB = createUser(db, {
      username: 'active-super-b',
      password: SECOND_ADMIN_PW,
      role: 'super_admin',
    });
    assert.equal(resolveStandaloneOwner(db, { autoBindUnique: true }).status, 'ambiguous');
    assert.deepEqual(readOwnerBindingSnapshot(db), []);

    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(activeB.id);
    const first = resolveStandaloneOwner(db, { autoBindUnique: true });
    assert.equal(first.status, 'bound');
    if (first.status === 'bound') assert.equal(first.user.id, activeA.id);
    const firstRows = readOwnerBindingSnapshot(db);
    assert.equal(firstRows.length, 1);
    assert.equal(firstRows[0]?.userId, activeA.id);

    const second = resolveStandaloneOwner(db, { autoBindUnique: true });
    assert.equal(second.status, 'bound');
    assert.deepEqual(readOwnerBindingSnapshot(db), firstRows);
  } finally {
    db.close();
  }
});

test('unbound target migration never writes owner_binding when two active super_admins exist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v3-unbound-multi-admin-'));
  try {
    const sourceDbPath = makeV2Source(dir);
    const targetDbPath = join(dir, 'multi-admin-target.sqlite');
    const first = migrateV2ToV3({
      sourceDbPath,
      targetDbPath,
      adminUsername: 'admin',
      adminPassword: MIGRATE_PW,
    });
    assert.equal(first.ok, true);

    const db = openDatabase(targetDbPath, { initSchema: true });
    db.prepare('DELETE FROM user_settings WHERE setting_key = ?').run(STANDALONE_OWNER_BINDING_KEY);
    createUser(db, {
      username: 'second-active-super',
      password: SECOND_ADMIN_PW,
      role: 'super_admin',
    });
    db.close();

    const second = migrateV2ToV3({
      sourceDbPath,
      targetDbPath,
      adminUsername: 'admin',
      adminPassword: MIGRATE_PW,
    });
    assert.equal(second.ok, true);

    const check = openDatabase(targetDbPath, { readOnly: true });
    assert.deepEqual(readOwnerBindingSnapshot(check), []);
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unbound target migration never writes owner_binding for a same-name ordinary member', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v3-unbound-member-admin-'));
  try {
    const sourceDbPath = makeV2Source(dir);
    const targetDbPath = join(dir, 'member-admin-target.sqlite');
    const seed = openDatabase(targetDbPath, { initSchema: true });
    const member = createUser(seed, {
      username: 'admin',
      password: MEMBER_PW,
      role: 'member',
    });
    seed.close();

    const report = migrateV2ToV3({
      sourceDbPath,
      targetDbPath,
      adminUsername: 'admin',
      adminPassword: MIGRATE_PW,
    });
    assert.equal(report.ok, true);
    assert.equal(report.ownerUserId, member.id);

    const check = openDatabase(targetDbPath, { readOnly: true });
    assert.deepEqual(readOwnerBindingSnapshot(check), []);
    assert.equal(
      (check.prepare('SELECT COUNT(*) AS n FROM users WHERE role = ?').get('super_admin') as { n: number }).n,
      0
    );
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unbound target migration never writes owner_binding for a disabled super_admin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-v3-unbound-disabled-admin-'));
  try {
    const sourceDbPath = makeV2Source(dir);
    const targetDbPath = join(dir, 'disabled-admin-target.sqlite');
    const seed = openDatabase(targetDbPath, { initSchema: true });
    const disabled = createUser(seed, {
      username: 'admin',
      password: SECOND_ADMIN_PW,
      role: 'super_admin',
    });
    seed.exec('DROP TRIGGER IF EXISTS trg_protect_last_super_admin_update');
    seed.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(disabled.id);
    seed.close();

    const report = migrateV2ToV3({
      sourceDbPath,
      targetDbPath,
      adminUsername: 'admin',
      adminPassword: MIGRATE_PW,
    });
    assert.equal(report.ok, true);
    assert.equal(report.ownerUserId, disabled.id);

    const check = openDatabase(targetDbPath, { readOnly: true });
    assert.deepEqual(readOwnerBindingSnapshot(check), []);
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Relay 1.1 without persisted owner_binding returns not_owner until startup backfill binds the unique active super_admin', async () => {
  await withEnv({ WB_RELAY_OWNER_USER_ID: undefined }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-v3-relay-requires-binding-'));
    try {
      const sourceDbPath = makeV2Source(dir);
      const targetDbPath = join(dir, 'relay-unbound.sqlite');
      const migrated = migrateV2ToV3({
        sourceDbPath,
        targetDbPath,
        adminUsername: 'admin',
        adminPassword: MIGRATE_PW,
      });
      assert.equal(migrated.ok, true);

      const db = openDatabase(targetDbPath, { initSchema: true });
      db.prepare('DELETE FROM user_settings WHERE setting_key = ?').run(STANDALONE_OWNER_BINDING_KEY);
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'super_admin' AND status = 'active'").get() as { n: number }).n,
        1
      );

      const { app, relayBridge } = createApiApp({ db });
      try {
        registerRelay11(relayBridge);
        const cookie = await login(app, 'admin', MIGRATE_PW);
        const readModels = async (): Promise<ModelsBody> =>
          (await (
            await app.request('http://127.0.0.1/api/ai/models', {
              headers: { cookie },
            })
          ).json()) as ModelsBody;

        const before = await readModels();
        for (const feature of [before.features.memory, before.features.hostDocs]) {
          assert.equal(feature.supported, true);
          assert.equal(feature.eligible, false);
          assert.equal(feature.effective, false);
          assert.equal(feature.reason, 'not_owner');
        }
        assert.equal(before.canHostMemory, false);
        assert.equal(before.canHostDocs, false);
        assert.deepEqual(readOwnerBindingSnapshot(db), []);

        ensureInitialSuperAdmin(db, { standaloneDesktop: false, edition: 'personal', env: {} });
        const bound = readOwnerBindingSnapshot(db);
        assert.equal(bound.length, 1);
        assert.equal(bound[0]?.userId, migrated.ownerUserId);

        const after = await readModels();
        for (const feature of [after.features.memory, after.features.hostDocs]) {
          assert.equal(feature.supported, true);
          assert.equal(feature.eligible, true);
          assert.equal(feature.effective, true);
          assert.equal(feature.reason, 'ok');
        }
        assert.equal(after.canHostMemory, true);
        assert.equal(after.canHostDocs, true);
      } finally {
        await relayBridge.close();
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
