/**
 * wb-040 事项16 划词来源契约 · 片2 服务端实现回归
 * 覆盖 resolveQuoteGuard 单元判定、hydrateUiContext 纵深防御、异步合法来源派发与畸形来源中性保护。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createApiApp } from '../src/app.js';
import { RelayBridge, type RelayDispatchPayload } from '../src/ai/relay-bridge.js';
import { resolveQuoteGuard } from '../src/ai/quote-source.js';
import { buildGlobalAiContext, buildNaturalChineseSystemPrompt, hydrateUiContext } from '../src/ai/context-builder.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { ISOLATED_QUOTE_NOTICE, QUOTE_SOURCE_UNVERIFIED_CODE, QUOTE_SOURCE_UNVERIFIED_NOTICE, type Actor } from '@workbench/shared';

const NOW = '2026-12-28T01:00:00.000Z';
const TODAY = '2026-12-28';
const NORM_TITLE = '普通任务FACT-TASK-4820质检抽样';
const FREE_NOTE = 'FACT-NOTE-6159: 琥珀号备件库位编号为B区四排九号';
const ISO_TITLE = 'ISOMULTI777777';
const src = (entityType: string, entityId: string, projectId: string | null, field: string, version = 1) => ({
  entityType, entityId, projectId, field, version,
});

function makeUser(db: DatabaseSync, username: string) {
  const user = createUser(db, { username, password: '{{SECRET_6k1fm0qa}}', role: 'member' });
  const token = createUserApiToken(db, { userId: user.id, name: `${username}-full`, scopes: ['full'], allowDirectWrite: true });
  return { user, token: token.plainToken };
}

function actorOf(user: { id: string; username: string }): Actor {
  return {
    userId: user.id, username: user.username, displayName: user.username, role: 'member', status: 'active',
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
    aiPolicy: { chat: true, directWrite: true, hostMemory: false, hostDocs: false, dailyLimit: 100, allowedModels: [] },
    authType: 'session', allowDirectWrite: true,
  } as Actor;
}

function seed(db: DatabaseSync) {
  const owner = makeUser(db, 'wb040s-owner');
  const member = makeUser(db, 'wb040s-member');
  const stranger = makeUser(db, 'wb040s-stranger');
  const sql = (q: string, ...p: Array<string | number | null>) => db.prepare(q).run(...p);
  const oid = owner.user.id;
  sql(`INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, progress_summary, created_at, updated_at) VALUES ('p_norm', ?, '蓝鲸港项目FACT-ALPHA-7391', 'shared', 'normal', '已完成现状调研', ?, ?)`, oid, NOW, NOW);
  sql(`INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_iso', ?, 'ISOMULTI777777 玄武密室', 'private', 'isolated', ?, ?)`, oid, NOW, NOW);
  sql(`INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_iso_shared', ?, '共享隔离项目', 'shared', 'isolated', ?, ?)`, oid, NOW, NOW);
  sql(`INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_priv_iso', ?, '私有隔离残留成员', 'private', 'isolated', ?, ?)`, oid, NOW, NOW);
  sql(`INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('p_norm', ?, 'viewer', ?)`, member.user.id, NOW);
  sql(`INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('p_iso_shared', ?, 'viewer', ?)`, member.user.id, NOW);
  sql(`INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('p_priv_iso', ?, 'viewer', ?)`, member.user.id, NOW);
  sql(`INSERT INTO tasks (id, owner_id, project_id, title, status, created_at, updated_at) VALUES ('t_norm', ?, 'p_norm', ?, 'todo', ?, ?)`, oid, NORM_TITLE, NOW, NOW);
  sql(`INSERT INTO tasks (id, owner_id, project_id, title, status, created_at, updated_at) VALUES ('t_iso', ?, 'p_iso', ?, 'todo', ?, ?)`, oid, ISO_TITLE, NOW, NOW);
  sql(`INSERT INTO tasks (id, owner_id, project_id, title, status, created_at, updated_at) VALUES ('t_iso_shared', ?, 'p_iso_shared', ?, 'todo', ?, ?)`, oid, '共享隔离任务SECRET777', NOW, NOW);
  sql(`INSERT INTO tasks (id, owner_id, project_id, title, status, created_at, updated_at) VALUES ('t_priv_iso', ?, 'p_priv_iso', ?, 'todo', ?, ?)`, oid, '私有隔离任务RESIDUAL777', NOW, NOW);
  sql(`INSERT INTO notes (id, owner_id, project_id, content, created_at, updated_at) VALUES ('n_free', ?, NULL, ?, ?, ?)`, oid, FREE_NOTE, NOW, NOW);
  sql(`INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, all_day, created_at, updated_at) VALUES ('e_norm', ?, 'p_norm', '普通日程EVT-777', '2026-12-28', '2026-12-28', 0, ?, ?)`, oid, NOW, NOW);
  return { owner, member, stranger };
}

test('wb040 S1: resolveQuoteGuard 普通/无项目/项目/日程来源核实放行并生成标签', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const { owner } = seed(db);
    const actor = actorOf(owner.user);
    const taskRes = resolveQuoteGuard(db, actor, { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title') });
    assert.equal(taskRes.action, 'allow');
    assert.equal(taskRes.action === 'allow' && taskRes.verified.label, 'task:t_norm@1#title');
    assert.equal(taskRes.action === 'allow' && taskRes.verified.projectId, 'p_norm');

    const noteRes = resolveQuoteGuard(db, actor, { selectedQuote: 'FACT-NOTE-6159', selectedQuoteSource: src('note', 'n_free', null, 'content') });
    assert.equal(noteRes.action, 'allow');
    assert.equal(noteRes.action === 'allow' && noteRes.verified.projectId, null);
    assert.equal(noteRes.action === 'allow' && noteRes.verified.label, 'note:n_free@1#content');

    const projRes = resolveQuoteGuard(db, actor, { selectedQuote: '已完成现状调研', selectedQuoteSource: src('project', 'p_norm', 'p_norm', 'progress_summary') });
    assert.equal(projRes.action, 'allow');
    assert.equal(projRes.action === 'allow' && projRes.verified.label, 'project:p_norm@1#progress_summary');

    const evtRes = resolveQuoteGuard(db, actor, { selectedQuote: 'EVT-777', selectedQuoteSource: src('event', 'e_norm', 'p_norm', 'title') });
    assert.equal(evtRes.action, 'allow');
  } finally {
    db.close();
  }
});

test('wb040 S2: resolveQuoteGuard 缺来源/畸形/错配/过期/文本不符一律中性，无划词为 none', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const { owner } = seed(db);
    const actor = actorOf(owner.user);
    const neutralCases: Array<[string, Record<string, unknown>]> = [
      ['缺 source', { selectedQuote: 'FACT-TASK-4820' }],
      ['source 非对象', { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: 'task:t_norm@1#title' }],
      ['缺 version', { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: { entityType: 'task', entityId: 't_norm', projectId: 'p_norm', field: 'title' } }],
      ['version 非整数', { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: { entityType: 'task', entityId: 't_norm', projectId: 'p_norm', field: 'title', version: '1' } }],
      ['未知实体类型', { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: { entityType: 'document', entityId: 't_norm', projectId: 'p_norm', field: 'title', version: 1 } }],
      ['字段不在白名单', { selectedQuote: 'p_norm', selectedQuoteSource: src('task', 't_norm', 'p_norm', 'project_id') }],
      ['版本过期', { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title', 2) }],
      ['项目错配', { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: src('task', 't_norm', 'p_iso', 'title') }],
      ['无项目对象错配', { selectedQuote: 'FACT-NOTE-6159', selectedQuoteSource: src('note', 'n_free', 'p_norm', 'content') }],
      ['文本不在字段', { selectedQuote: '不存在的伪造片段', selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title') }],
      ['对象缺失', { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: src('task', 't_missing', 'p_norm', 'title') }],
      ['超长选文', { selectedQuote: 'x'.repeat(2001), selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title') }],
    ];
    for (const [label, ui] of neutralCases) {
      const res = resolveQuoteGuard(db, actor, ui);
      assert.equal(res.action, 'neutral', label);
      assert.equal(res.action === 'neutral' && res.code, QUOTE_SOURCE_UNVERIFIED_CODE, label);
      assert.equal(res.action === 'neutral' && res.message, QUOTE_SOURCE_UNVERIFIED_NOTICE, label);
    }
    assert.equal(resolveQuoteGuard(db, actor, {}).action, 'none');
    assert.equal(resolveQuoteGuard(db, actor, null).action, 'none');
  } finally {
    db.close();
  }
});

test('wb040 S3: resolveQuoteGuard 隔离可见判定与残留成员/共享可见性', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const { owner, member, stranger } = seed(db);
    const ownerActor = actorOf(owner.user);
    const memberActor = actorOf(member.user);
    const strangerActor = actorOf(stranger.user);

    const isoTask = resolveQuoteGuard(db, ownerActor, { selectedQuote: ISO_TITLE, selectedQuoteSource: src('task', 't_iso', 'p_iso', 'title') });
    assert.equal(isoTask.action, 'isolated');
    assert.equal(isoTask.action === 'isolated' && isoTask.notice, ISOLATED_QUOTE_NOTICE);
    const isoProject = resolveQuoteGuard(db, ownerActor, { selectedQuote: 'ISOMULTI777777', selectedQuoteSource: src('project', 'p_iso', 'p_iso', 'name') });
    assert.equal(isoProject.action, 'isolated');

    // 共享隔离项目成员：可见 → 隔离固定提示（不冒称普通、不泄露不存在）。
    const sharedIso = resolveQuoteGuard(db, memberActor, { selectedQuote: 'SECRET777', selectedQuoteSource: src('task', 't_iso_shared', 'p_iso_shared', 'title') });
    assert.equal(sharedIso.action, 'isolated');
    // 私有隔离项目残留成员（visibility=private + project_members 残留）：不可见 → 中性，不泄露隔离存在。
    const residual = resolveQuoteGuard(db, memberActor, { selectedQuote: 'RESIDUAL777', selectedQuoteSource: src('task', 't_priv_iso', 'p_priv_iso', 'title') });
    assert.equal(residual.action, 'neutral');
    // 共享普通项目成员可见 → 放行；非成员无权 → 中性。
    const memberNorm = resolveQuoteGuard(db, memberActor, { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title') });
    assert.equal(memberNorm.action, 'allow');
    const strangerNorm = resolveQuoteGuard(db, strangerActor, { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title') });
    assert.equal(strangerNorm.action, 'neutral');
    const strangerIso = resolveQuoteGuard(db, strangerActor, { selectedQuote: ISO_TITLE, selectedQuoteSource: src('task', 't_iso', 'p_iso', 'title') });
    assert.equal(strangerIso.action, 'neutral');
  } finally {
    db.close();
  }
});

test('wb040 S4: 派发前策略/归属/版本/内容变化复核复用同一守卫', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const { owner, member } = seed(db);
    const actor = actorOf(owner.user);
    const memberActor = actorOf(member.user);
    const ui = { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title') };
    assert.equal(resolveQuoteGuard(db, actor, ui).action, 'allow');

    // 策略变化：普通 → 隔离（派发前复核应为 isolated，固定提示零派发）。
    db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = 'p_norm'`).run();
    assert.equal(resolveQuoteGuard(db, actor, ui).action, 'isolated');
    db.prepare(`UPDATE projects SET ai_scope_policy = 'normal' WHERE id = 'p_norm'`).run();

    // 版本变化：失效 → 中性。
    db.prepare(`UPDATE tasks SET version = version + 1 WHERE id = 't_norm'`).run();
    assert.equal(resolveQuoteGuard(db, actor, ui).action, 'neutral');
    db.prepare(`UPDATE tasks SET version = 1 WHERE id = 't_norm'`).run();

    // 移项：归属错配 → 中性。
    db.prepare(`UPDATE tasks SET project_id = 'p_iso' WHERE id = 't_norm'`).run();
    assert.equal(resolveQuoteGuard(db, actor, ui).action, 'neutral');
    db.prepare(`UPDATE tasks SET project_id = 'p_norm' WHERE id = 't_norm'`).run();

    // 内容变化（同版本但正文已改）：选文不再对应 → 中性。
    db.prepare(`UPDATE tasks SET title = '已被改写的任务标题' WHERE id = 't_norm'`).run();
    assert.equal(resolveQuoteGuard(db, actor, ui).action, 'neutral');
    db.prepare(`UPDATE tasks SET title = ? WHERE id = 't_norm'`).run(NORM_TITLE);

    // 共享转私有（残留成员）：成员不再可见 → 中性，不冒称隔离。
    db.prepare(`UPDATE projects SET visibility = 'private' WHERE id = 'p_norm'`).run();
    const memberUi = { selectedQuote: 'FACT-TASK-4820', selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title') };
    assert.equal(resolveQuoteGuard(db, memberActor, memberUi).action, 'neutral');
  } finally {
    db.close();
  }
});

test('wb040 S5: hydrateUiContext 仅注入已核实来源，系统提示携带核实来源标签', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const { owner } = seed(db);
    const actor = actorOf(owner.user);
    const ui = { view: 'notes', selectedQuote: 'FACT-NOTE-6159' };
    const unverified = hydrateUiContext(db, actor, ui, { isGlobalScope: true, todayYmd: TODAY });
    assert.equal(unverified?.selectedQuote, undefined, '未核实来源不得注入划词');
    assert.equal(unverified?.quoteSourceLabel, undefined);

    const guard = resolveQuoteGuard(db, actor, {
      selectedQuote: 'FACT-NOTE-6159',
      selectedQuoteSource: src('note', 'n_free', null, 'content'),
    });
    assert.equal(guard.action, 'allow');
    const verified = hydrateUiContext(db, actor, ui, {
      isGlobalScope: true, todayYmd: TODAY, verifiedQuote: guard.action === 'allow' ? guard.verified : null,
    });
    assert.equal(verified?.selectedQuote, 'FACT-NOTE-6159');
    assert.equal(verified?.quoteSourceLabel, 'note:n_free@1#content');
    const globalCtx = buildGlobalAiContext(db, actor, TODAY);
    const prompt = buildNaturalChineseSystemPrompt(globalCtx, {
      hydrated: verified, allowDirectWrite: false, enableToolQueries: true,
    });
    assert.ok(prompt.includes('用户划词引用：「FACT-NOTE-6159」（来源：note:n_free@1#content）'));
  } finally {
    db.close();
  }
});

test('wb040 S6: 路由层异步合法普通来源照常派发并注入核实来源；畸形 source 走 422 中性', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = makeUser(db, 'wb040s-route-owner');
  const sql = (q: string, ...p: Array<string | number | null>) => db.prepare(q).run(...p);
  sql(`INSERT INTO notes (id, owner_id, project_id, content, created_at, updated_at) VALUES ('n_free', ?, NULL, ?, ?, ?)`, owner.user.id, FREE_NOTE, NOW, NOW);
  const bridge = new RelayBridge();
  const { app } = createApiApp({ db, relayBridge: bridge });
  const post = async (body: Record<string, unknown>) => {
    const res = await app.request('http://127.0.0.1/api/ai/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner.token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const takeTask = async (timeoutMs = 2_000): Promise<RelayDispatchPayload> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const task = await bridge.take(0);
      if (task) return task;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for relay task');
  };
  try {
    await bridge.take(0);
    // 畸形 source 不得成为 400 schema 错误，而是统一 422 中性保护且零落盘。
    for (const bad of ['not-an-object', { entityType: 'task', entityId: 't_norm', projectId: 'p_norm', field: 'title', version: '1' }, null]) {
      const res = await post({ scopeId: 'global', message: 'wb040-S6 畸形来源', uiContext: { view: 'notes', selectedQuote: FREE_NOTE, selectedQuoteSource: bad } });
      assert.equal(res.status, 422);
      assert.equal(res.body.code, QUOTE_SOURCE_UNVERIFIED_CODE);
      assert.equal(res.body.error, QUOTE_SOURCE_UNVERIFIED_NOTICE);
    }
    // 异步合法普通来源：正常派发并注入核实来源标签。
    const ok = await post({
      scopeId: 'global',
      message: 'wb040-S6 异步合法来源',
      uiContext: { view: 'notes', selectedQuote: 'FACT-NOTE-6159', selectedQuoteSource: src('note', 'n_free', null, 'content') },
    });
    assert.equal(ok.status, 202);
    assert.equal(ok.body.status, 'queued');
    const task = await takeTask();
    const text = JSON.stringify(task.messages);
    assert.ok(text.includes('FACT-NOTE-6159'), '异步助手收件必须含实选划词');
    assert.ok(text.includes('note:n_free@1#content'), '异步助手收件必须含核实来源');
    bridge.reply({ id: task.id, session: task.session, text: '收到异步划词。' });
    const deadline = Date.now() + 2_000;
    let done = false;
    while (Date.now() < deadline && !done) {
      const r = await app.request(`http://127.0.0.1/api/ai/jobs/${String(ok.body.jobId)}`, {
        headers: { authorization: `Bearer ${owner.token}` },
      });
      const j = (await r.json()) as { job: { status: string } };
      done = j.job.status === 'completed';
      if (!done) await new Promise((res) => setTimeout(res, 20));
    }
    assert.equal(done, true);
    // 兼容旧调用：uiContext 携带未知扩展字段且无划词时照常派发。
    const compat = await post({ scopeId: 'global', message: 'wb040-S6 兼容无划词', uiContext: { view: 'tasks', futureField: 'x' } });
    assert.equal(compat.status, 202);
    assert.equal(compat.body.status, 'queued');
    const task2 = await takeTask();
    bridge.reply({ id: task2.id, session: task2.session, text: '兼容回复。' });
  } finally {
    await bridge.close();
    db.close();
  }
});

test('wb040 S7: 2001 字超长选文双路由返回中性 422 零写入；1900 字合法普通选文完整保留不截断', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = makeUser(db, 'wb040s-len-owner');
  const longQuote = `${'甲'.repeat(1888)}TAIL-1900-OK`;
  assert.equal(longQuote.length, 1900);
  const overQuote = `${'乙'.repeat(2001)}`;
  const noteBody = `${longQuote} ${overQuote}`;
  db.prepare(`INSERT INTO notes (id, owner_id, project_id, content, created_at, updated_at) VALUES ('n_long', ?, NULL, ?, ?, ?)`).run(
    owner.user.id, noteBody, NOW, NOW
  );
  const bridge = new RelayBridge();
  const { app } = createApiApp({ db, relayBridge: bridge });
  const post = async (path: '/api/ai/chat' | '/api/ai/jobs', body: Record<string, unknown>) => {
    const res = await app.request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner.token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    await bridge.take(0);
    for (const path of ['/api/ai/chat', '/api/ai/jobs'] as const) {
      const overRes = await post(path, {
        scopeId: 'global',
        message: `wb040-S7-over-${path}`,
        uiContext: { view: 'notes', selectedQuote: overQuote, selectedQuoteSource: src('note', 'n_long', null, 'content') },
      });
      assert.equal(overRes.status, 422, `${path} 2001 字选文应走中性 422`);
      assert.equal(overRes.body.code, QUOTE_SOURCE_UNVERIFIED_CODE);
      assert.equal(overRes.body.error, QUOTE_SOURCE_UNVERIFIED_NOTICE);
    }
    assert.equal((db.prepare('SELECT COUNT(*) AS cnt FROM chat_messages').get() as { cnt: number }).cnt, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS cnt FROM ai_jobs').get() as { cnt: number }).cnt, 0);
    // 1900 字合法核实普通选文：200 放行且系统提示完整保留尾字无省略号。
    const okPromise = post('/api/ai/chat', {
      scopeId: 'global',
      message: 'wb040-S7-1900 请解释',
      uiContext: { view: 'notes', selectedQuote: longQuote, selectedQuoteSource: src('note', 'n_long', null, 'content') },
    });
    let task: RelayDispatchPayload | null = null;
    for (let i = 0; i < 100 && !task; i++) {
      task = await bridge.take(0);
      if (!task) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(task, '1900 字合法普通选文应派发');
    const sent = JSON.stringify(task.messages);
    assert.ok(sent.includes(longQuote), '系统提示应完整保留 1900 字选文');
    assert.ok(sent.includes('TAIL-1900-OK') && !sent.includes('甲甲甲…'), '不得按 1500 字截断加省略号');
    assert.ok(sent.includes('note:n_long@1#content'));
    bridge.reply({ id: task.id, session: task.session, text: '收到长选文。' });
    const okRes = await okPromise;
    assert.equal(okRes.status, 200);
  } finally {
    await bridge.close();
    db.close();
  }
});
