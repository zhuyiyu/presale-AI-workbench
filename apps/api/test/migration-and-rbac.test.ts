import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApiApp } from '../src/app.js';
import { sha256Hex } from '../src/auth/crypto.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { migrateV2ToV3 } from '../src/db/migrate-v2-to-v3.js';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'wb-v3-mig-'));
}

test('Multi-role RBAC isolation, shared project ACL, and global AI privacy barrier via HTTP', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'PassWord!1', role: 'super_admin', aiPolicy: { hostMemory: true, hostDocs: true } });
  const admin = createUser(db, { username: 'adm', password: 'PassWord!2', role: 'admin' });
  const memberA = createUser(db, { username: 'alice', password: 'PassWord!3', role: 'member' });
  const memberB = createUser(db, { username: 'bob', password: 'PassWord!4', role: 'member' });
  const guest = createUser(db, { username: 'guest1', password: 'PassWord!5', role: 'guest' });

  const tokSa = createUserApiToken(db, { userId: sa.id, name: 'sa-full', scopes: ['full'], allowDirectWrite: true });
  const tokAdmin = createUserApiToken(db, { userId: admin.id, name: 'adm-full', scopes: ['full'], allowDirectWrite: true });
  const tokA = createUserApiToken(db, { userId: memberA.id, name: 'a-full', scopes: ['full'], allowDirectWrite: true });
  const tokB = createUserApiToken(db, { userId: memberB.id, name: 'b-full', scopes: ['full'], allowDirectWrite: true });
  const tokG = createUserApiToken(db, { userId: guest.id, name: 'g-full', scopes: ['full'], allowDirectWrite: true });

  const { app } = createApiApp({ db });

  // 1. Capability mode check: only super_admin gets full/hostMemory; everyone else locked to restricted
  const capSa = (await (
    await app.request('http://127.0.0.1/api/agent/capability', {
      headers: { authorization: `Bearer ${tokSa.plainToken}` },
    })
  ).json()) as { capabilityMode: string; canHostMemory: boolean; canHostDocs: boolean };
  assert.equal(capSa.capabilityMode, 'full');
  assert.equal(capSa.canHostMemory, false);
  assert.equal(capSa.canHostDocs, false);

  for (const tok of [tokAdmin, tokA, tokG]) {
    const cap = (await (
      await app.request('http://127.0.0.1/api/agent/capability', {
        headers: { authorization: `Bearer ${tok.plainToken}` },
      })
    ).json()) as { capabilityMode: string; canHostMemory: boolean; canHostDocs: boolean };
    assert.equal(cap.capabilityMode, 'restricted');
    assert.equal(cap.canHostMemory, false);
    assert.equal(cap.canHostDocs, false);
  }

  // 2. Alice creates a private project, a privacy-isolated project, and a shared project
  const pPrivRes = await app.request('http://127.0.0.1/api/actions/project.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokA.plainToken}` },
    body: JSON.stringify({ via: 'web', payload: { name: 'Alice 私有项目' } }),
  });
  const pPrivId = ((await pPrivRes.json()) as { data: { project: { id: string } } }).data.project.id;

  const pIsoRes = await app.request('http://127.0.0.1/api/actions/project.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokA.plainToken}` },
    body: JSON.stringify({
      via: 'web',
      payload: { name: 'Alice 绝密隔离项目', aiScopePolicy: 'isolated' },
    }),
  });
  const pIsoId = ((await pIsoRes.json()) as { data: { project: { id: string } } }).data.project.id;

  // Create calendar events under both projects
  await app.request('http://127.0.0.1/api/actions/event.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokA.plainToken}` },
    body: JSON.stringify({
      via: 'web',
      payload: { projectId: pPrivId, title: '普通会议', startDate: '2026-12-25', startTime: '10:00', endTime: '11:00' },
    }),
  });
  await app.request('http://127.0.0.1/api/actions/event.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokA.plainToken}` },
    body: JSON.stringify({
      via: 'web',
      payload: { projectId: pIsoId, title: '绝密评审会', startDate: '2026-12-25', startTime: '14:00', endTime: '15:00' },
    }),
  });

  // 3. Global AI privacy isolation: /api/projects?globalAi=1 and /api/agent/events MUST exclude isolated project
  const aliceNormalProjects = (await (
    await app.request('http://127.0.0.1/api/projects', {
      headers: { authorization: `Bearer ${tokA.plainToken}` },
    })
  ).json()) as { projects: Array<{ id: string }> };
  assert.equal(aliceNormalProjects.projects.length, 2);

  const aliceGlobalAiProjects = (await (
    await app.request('http://127.0.0.1/api/projects?globalAi=1', {
      headers: { authorization: `Bearer ${tokA.plainToken}` },
    })
  ).json()) as { projects: Array<{ id: string }> };
  assert.deepEqual(
    aliceGlobalAiProjects.projects.map((p) => p.id),
    [pPrivId]
  );

  const agentEvents = (await (
    await app.request('http://127.0.0.1/api/agent/events?from=2026-12-24&to=2026-12-26', {
      headers: { authorization: `Bearer ${tokA.plainToken}` },
    })
  ).json()) as { events: Array<{ title: string }> };
  assert.deepEqual(
    agentEvents.events.map((e) => e.title),
    ['普通会议']
  );

  // 4. Admin & Bob CANNOT see Alice's private projects
  const adminProjects = (await (
    await app.request('http://127.0.0.1/api/projects', {
      headers: { authorization: `Bearer ${tokAdmin.plainToken}` },
    })
  ).json()) as { projects: Array<{ id: string }> };
  assert.equal(adminProjects.projects.length, 0);

  // 5. Alice shares pPrivId with Bob (editor) and Guest (viewer)
  await app.request('http://127.0.0.1/api/actions/project.share_member', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokA.plainToken}` },
    body: JSON.stringify({ via: 'web', payload: { projectId: pPrivId, userId: memberB.id, role: 'editor' } }),
  });
  await app.request('http://127.0.0.1/api/actions/project.share_member', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokA.plainToken}` },
    body: JSON.stringify({ via: 'web', payload: { projectId: pPrivId, userId: guest.id, role: 'viewer' } }),
  });

  // Guest can read shared project, CANNOT create project, CANNOT create task in viewer project
  const guestProjects = (await (
    await app.request('http://127.0.0.1/api/projects', {
      headers: { authorization: `Bearer ${tokG.plainToken}` },
    })
  ).json()) as { projects: Array<{ id: string }> };
  assert.deepEqual(
    guestProjects.projects.map((p) => p.id),
    [pPrivId]
  );

  const guestCreateProj = await app.request('http://127.0.0.1/api/actions/project.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokG.plainToken}` },
    body: JSON.stringify({ via: 'web', payload: { name: 'Guest Project' } }),
  });
  assert.equal(guestCreateProj.status, 403);

  const guestCreateTask = await app.request('http://127.0.0.1/api/actions/task.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokG.plainToken}` },
    body: JSON.stringify({ via: 'web', payload: { projectId: pPrivId, title: 'Guest Edit Denied' } }),
  });
  assert.equal(guestCreateTask.status, 403);

  // Bob (editor) CAN create task in shared project, CANNOT access Alice's isolated private project
  const bobCreateTask = await app.request('http://127.0.0.1/api/actions/task.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokB.plainToken}` },
    body: JSON.stringify({ via: 'web', payload: { projectId: pPrivId, title: 'Bob Editor Task' } }),
  });
  assert.equal(bobCreateTask.status, 200);

  const bobOnIsolated = await app.request('http://127.0.0.1/api/actions/task.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokB.plainToken}` },
    body: JSON.stringify({ via: 'web', payload: { projectId: pIsoId, title: 'Cross-Tenant Blocked' } }),
  });
  assert.equal(bobOnIsolated.status, 403);

  db.close();
});

test('Migration: synthetic V2.5 SQLite snapshot (projects, tasks, events, notes, chat, focus/TOP3, history suggestions) migrates losslessly, read-only, and idempotently', () => {
  const dir = makeTempDir();
  let src: DatabaseSync | null = null;
  let targetDb: DatabaseSync | null = null;
  try {
    const srcPath = join(dir, 'synthetic-v25-core.sqlite');
    const targetPath = join(dir, 'v3-from-synthetic.sqlite');

    src = new DatabaseSync(srcPath);
    src.exec(`
      CREATE TABLE app_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE extra_chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    const stateJson = {
      revision: 12,
      projects: [
        {
          id: 'p_syn_1',
          name: '合成迁移项目',
          client: '合成客户',
          type: '技术标书撰写',
          stage: '标书编制',
          status: 'active',
          priority: '高',
          risk: '低',
          progress: '初稿完成',
          nextStep: '终审',
          due: '2026-12-30',
          modules: ['存储'],
        },
        {
          id: 'p_syn_iso',
          name: '合成隔离项目',
          type: '专项咨询',
          stage: '执行中',
          status: 'active',
          aiScopePolicy: { excludeFromGlobalAi: true, forbidCrossProject: true },
        },
      ],
      tasks: [
        {
          id: 't_syn_1',
          projectId: 'p_syn_1',
          title: '合成 TOP3 任务',
          status: 'doing',
          priority: '高',
          due: '2026-12-26',
          scheduledDate: '2026-12-25',
          scheduledStart: '14:00',
          scheduledEnd: '15:30',
        },
        { id: 't_syn_2', projectId: 'p_syn_1', title: '合成待办任务', status: 'todo' },
        { id: 't_syn_3', projectId: 'p_missing', title: '合成历史无主任务', status: 'todo' },
      ],
      events: [
        {
          id: 'e_syn_1',
          projectId: 'p_syn_1',
          title: '合成评审会',
          date: '2026-12-25',
          start: '10:00',
          end: '11:00',
          note: '合成地点',
        },
      ],
      notes: [
        {
          id: 'n_syn_1',
          projectId: 'p_syn_1',
          category: '客户沟通',
          text: '合成备注内容',
          createdAt: '2026-12-24T01:00:00Z',
        },
      ],
      inbox: [
        {
          id: 'ibx_syn_1',
          projectId: 'p_syn_1',
          action: 'task.create',
          status: 'pending',
          payload: { title: '合成历史建议任务' },
          summary: '补充资质材料',
          createdAt: '2026-12-24T03:00:00Z',
        },
        {
          id: 'ibx_syn_2',
          projectId: 'p_syn_1',
          action: 'note.create',
          status: 'confirmed',
          payload: { content: '已确认建议' },
          summary: '已确认的历史建议',
          createdAt: '2026-12-23T03:00:00Z',
        },
      ],
      settings: {
        focus: {
          '2026-12-24': { items: [{ taskId: 't_syn_1', locked: true }] },
        },
      },
    };
    src.prepare('INSERT INTO app_state (id, revision, data) VALUES (1, 12, ?)').run(JSON.stringify(stateJson));
    src.prepare('INSERT INTO extra_chat_messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)').run('p_syn_1', 'user', '合成用户消息', '2026-12-24T02:00:00Z');
    src.prepare('INSERT INTO extra_chat_messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)').run('p_syn_1', 'assistant', '合成助手回复', '2026-12-24T02:00:05Z');
    src.close();
    src = null;

    const beforeHash = sha256Hex(readFileSync(srcPath).toString('base64'));
    const report1 = migrateV2ToV3({
      sourceDbPath: srcPath,
      targetDbPath: targetPath,
      adminUsername: 'owner',
      adminPassword: 'V3MigrationPassword!1',
    });

    assert.equal(report1.ok, true, `Mismatches: ${report1.mismatches.join('; ')}`);
    assert.deepEqual(report1.mismatches, []);
    assert.equal(report1.sourceCounts.projects, 2);
    assert.equal(report1.sourceCounts.tasks, 3);
    assert.equal(report1.sourceCounts.events, 1);
    assert.equal(report1.sourceCounts.notes, 1);
    assert.equal(report1.sourceCounts.inbox, 2);
    assert.equal(report1.sourceCounts.chatMessages, 2);
    assert.deepEqual(report1.targetCounts, report1.sourceCounts);
    assert.ok(report1.sampleChecks.length > 0);
    assert.ok(report1.sampleChecks.every((c) => c.matched));

    // Verify settings.focus TOP3 mapping landed on tasks.pinned_top3_date and history suggestions survived
    targetDb = openDatabase(targetPath, { readOnly: true });
    const pinnedRow = targetDb
      .prepare("SELECT pinned_top3_date FROM tasks WHERE id = 't_syn_1'")
      .get() as { pinned_top3_date: string };
    assert.equal(pinnedRow.pinned_top3_date, '2026-12-24');
    const inboxRows = targetDb
      .prepare('SELECT id, status, action_name, summary_zh FROM inbox_suggestions ORDER BY id')
      .all() as Array<{ id: string; status: string; action_name: string; summary_zh: string }>;
    assert.deepEqual(inboxRows.map((r) => r.id), ['ibx_syn_1', 'ibx_syn_2']);
    assert.ok(inboxRows.some((r) => r.status === 'confirmed'));
    const orphanTask = targetDb
      .prepare("SELECT project_id, external_ref_json FROM tasks WHERE id = 't_syn_3'")
      .get() as { project_id: string | null; external_ref_json: string };
    assert.equal(orphanTask.project_id, null);
    assert.match(orphanTask.external_ref_json, /p_missing/);
    targetDb.close();
    targetDb = null;

    // Idempotent re-run produces identical counts with zero duplicate rows
    const report2 = migrateV2ToV3({
      sourceDbPath: srcPath,
      targetDbPath: targetPath,
      adminUsername: 'owner',
      adminPassword: 'V3MigrationPassword!1',
    });
    assert.equal(report2.ok, true, `Re-run mismatches: ${report2.mismatches.join('; ')}`);
    assert.deepEqual(report2.targetCounts, report1.targetCounts);
    targetDb = openDatabase(targetPath, { readOnly: true });
    const taskCount = (
      targetDb.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }
    ).n;
    assert.equal(taskCount, report1.targetCounts.tasks);
    const inboxCount = (
      targetDb.prepare('SELECT COUNT(*) AS n FROM inbox_suggestions').get() as { n: number }
    ).n;
    assert.equal(inboxCount, report1.targetCounts.inbox);
    targetDb.close();
    targetDb = null;

    // Source V2.5 snapshot bytes are 100% untouched
    const afterHash = sha256Hex(readFileSync(srcPath).toString('base64'));
    assert.equal(afterHash, beforeHash);
  } finally {
    try {
      src?.close();
    } catch {
      // ignore close errors
    }
    try {
      targetDb?.close();
    } catch {
      // ignore close errors
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Migration: full-table synthetic V2.5 SQLite (docs, learning, news, batches, isolated policy) 100% lossless + idempotent', () => {
  const dir = makeTempDir();
  try {
    const srcPath = join(dir, 'synthetic-v25.sqlite');
    const dstPath = join(dir, 'synthetic-v3.sqlite');

    const src = new DatabaseSync(srcPath);
    src.exec(`
      CREATE TABLE app_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE document_versions (project_id TEXT NOT NULL, task_id TEXT NOT NULL, version INTEGER NOT NULL, markdown TEXT NOT NULL, PRIMARY KEY (project_id, task_id, version));
      CREATE TABLE extra_chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE extra_change_batches (batch_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, before_revision INTEGER NOT NULL, after_revision INTEGER NOT NULL, entries_json TEXT NOT NULL, undo_snapshot_json TEXT NOT NULL, undone INTEGER NOT NULL DEFAULT 0, undone_at TEXT NOT NULL DEFAULT '', undone_revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE ai_settings (id INTEGER PRIMARY KEY CHECK (id = 1), data_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE learning_days (owner TEXT, day TEXT, article TEXT, progress TEXT DEFAULT '{}', status TEXT, lease TEXT, expires INTEGER, PRIMARY KEY (owner, day));
      CREATE TABLE news_snapshots (id TEXT PRIMARY KEY, data_json TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
      CREATE TABLE news_ai_cache (article_id TEXT NOT NULL, kind TEXT NOT NULL, input_hash TEXT NOT NULL, content TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, PRIMARY KEY (article_id, kind));
      CREATE TABLE news_states (article_id TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE news_chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, article_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
    `);

    const stateJson = {
      revision: 9,
      projects: [
        {
          id: 'p_open',
          name: '正常售前项目',
          type: '技术标书撰写',
          stage: '标书编制',
          status: 'active',
          priority: '高',
          client: '客户A',
          modules: ['存储', '灾备'],
          progress: '已完成初稿',
          nextStep: '终审',
          bidDue: '2026-12-30',
        },
        {
          id: 'p_secret',
          name: '隐私隔离项目',
          type: '专项咨询',
          stage: '执行中',
          status: 'active',
          aiScopePolicy: { excludeFromGlobalAi: true, forbidCrossProject: true },
        },
      ],
      tasks: [
        {
          id: 't_1',
          projectId: 'p_open',
          title: '核对报价',
          status: 'doing',
          priority: '高',
          due: '2026-12-26',
          scheduledDate: '2026-12-25',
          scheduledStart: '14:00',
          scheduledEnd: '15:30',
        },
        {
          id: 't_orphan',
          projectId: 'p_deleted_old',
          title: '历史无主任务',
          status: 'todo',
        },
      ],
      events: [
        {
          id: 'e_1',
          projectId: 'p_open',
          title: '客户方案评审',
          date: '2026-12-25',
          start: '10:00',
          end: '11:00',
          note: '腾讯会议',
        },
      ],
      notes: [
        { id: 'n_1', projectId: 'p_open', category: '客户沟通', text: '需要原厂5年维保函', createdAt: '2026-12-24T01:00:00Z' },
      ],
      inbox: [
        { id: 'ibx_1', projectId: 'p_open', action: 'task.create', status: 'pending', payload: { title: '补充资质' }, summary: '补充资质' },
      ],
      settings: {
        focus: {
          '2026-12-24': { items: [{ taskId: 't_1', locked: true }] },
        },
      },
    };

    src.prepare('INSERT INTO app_state (id, revision, data) VALUES (1, 9, ?)').run(JSON.stringify(stateJson));
    src.prepare('INSERT INTO document_versions VALUES (?, ?, ?, ?)').run('p_open', '', 1, '# 项目方案 v1');
    src.prepare('INSERT INTO document_versions VALUES (?, ?, ?, ?)').run('p_open', '', 2, '# 项目方案 v2');
    src.prepare('INSERT INTO extra_chat_messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)').run('p_open', 'user', '帮我梳理风险', '2026-12-24T02:00:00Z');
    src.prepare('INSERT INTO extra_chat_messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)').run('p_open', 'assistant', '主要风险有两项', '2026-12-24T02:00:05Z');
    src.prepare("INSERT INTO extra_change_batches VALUES (?, ?, ?, ?, ?, ?, 0, '', 0, ?)").run('bat_old_1', 'p_open', 8, 9, '[]', '{}', '2026-12-24T02:01:00Z');
    src.prepare('INSERT INTO ai_settings VALUES (1, ?, ?)').run('{"model":"neon"}', '2026-12-24T02:00:00Z');
    src.prepare('INSERT INTO learning_days VALUES (?, ?, ?, ?, ?, NULL, NULL)').run('owner', '2026-12-24', '{"title":"每日一知测试"}', '{"read":true}', 'ready');
    src.prepare('INSERT INTO news_snapshots VALUES (?, ?, ?, ?)').run('news_1', '{"title":"AI 新闻"}', '2026-12-24T00:00:00Z', '2026-12-24T01:00:00Z');
    src.prepare('INSERT INTO news_ai_cache VALUES (?, ?, ?, ?, ?, ?)').run('news_1', 'summary', 'h1', '要点摘要', '{}', '2026-12-24T01:00:00Z');
    src.prepare('INSERT INTO news_states VALUES (?, ?, ?)').run('news_1', '{"read":true,"starred":true}', '2026-12-24T01:10:00Z');
    src.prepare('INSERT INTO news_chat_messages (article_id, role, content, created_at) VALUES (?, ?, ?, ?)').run('news_1', 'user', '有什么影响？', '2026-12-24T01:12:00Z');
    src.close();

    const r1 = migrateV2ToV3({ sourceDbPath: srcPath, targetDbPath: dstPath });
    assert.equal(r1.ok, true, `Mismatches: ${r1.mismatches.join('; ')}`);
    assert.deepEqual(r1.sourceCounts, {
      projects: 2,
      tasks: 2,
      events: 1,
      notes: 1,
      inbox: 1,
      documents: 2,
      chatMessages: 2,
      changeBatches: 1,
      learningDays: 1,
      newsItems: 1,
      newsUserStates: 1,
    });
    assert.deepEqual(r1.targetCounts, r1.sourceCounts);

    // Verify isolated policy, TOP3 mapping, orphan projectId safety, news AI cache & chat preservation
    const dst = openDatabase(dstPath, { readOnly: true });
    const isoProj = dst.prepare('SELECT ai_scope_policy FROM projects WHERE id = ?').get('p_secret') as {
      ai_scope_policy: string;
    };
    assert.equal(isoProj.ai_scope_policy, 'isolated');

    const top3Task = dst
      .prepare('SELECT pinned_top3_date, scheduled_date, scheduled_start FROM tasks WHERE id = ?')
      .get('t_1') as { pinned_top3_date: string; scheduled_date: string; scheduled_start: string };
    assert.equal(top3Task.pinned_top3_date, '2026-12-24');
    assert.equal(top3Task.scheduled_date, '2026-12-25');
    assert.equal(top3Task.scheduled_start, '14:00');

    const orphanTask = dst
      .prepare('SELECT project_id, external_ref_json FROM tasks WHERE id = ?')
      .get('t_orphan') as { project_id: string | null; external_ref_json: string };
    assert.equal(orphanTask.project_id, null);
    assert.match(orphanTask.external_ref_json, /p_deleted_old/);

    const newsItem = dst.prepare('SELECT ai_cache_json FROM news_items WHERE id = ?').get('news_1') as {
      ai_cache_json: string;
    };
    assert.match(newsItem.ai_cache_json, /要点摘要/);

    const newsState = dst.prepare('SELECT chat_json FROM news_user_states WHERE item_id = ?').get('news_1') as {
      chat_json: string;
    };
    assert.match(newsState.chat_json, /有什么影响/);
    dst.close();

    // Idempotent second run
    const r2 = migrateV2ToV3({ sourceDbPath: srcPath, targetDbPath: dstPath });
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.targetCounts, r1.targetCounts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
