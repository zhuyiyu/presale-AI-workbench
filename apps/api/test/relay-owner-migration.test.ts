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
