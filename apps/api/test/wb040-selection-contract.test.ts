/**
 * wb-040 事项16 划词来源契约 · 服务端合成回归（红测，基线 ef0c4f2）
 * 契约依据 /tmp/opencode/wb-040-selection-arbitration.md 与 docs/wb-040-selection-decision-table.md。
 * 基线未实现来源契约与派发前复核，本文件 9/9 为红；旧无权断言冲突见 D10 单列说明。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createApiApp } from '../src/app.js';
import { setAsyncDispatchGateForTest } from '../src/routes/ai.js';
import { RelayBridge, type RelayDispatchPayload } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';

const RELAY_TOKEN = '{{SECRET_l3wbr0n4}}';
const ISOLATED_NOTICE = '这是隔离项目，暂不支持对选中的内容提问。';
const NEUTRAL_NOTICE = '无法确认选文来源，请重新选择。';
const NOW = '2026-12-28T01:00:00.000Z';
const ISO_TITLE = 'ISOMULTI777777';
const NORM_TITLE = 'FACT-TASK-4820: 北极星批次质检抽样比例为千分之三十七';
const NORM_NOTE = 'FACT-NOTE-6159: 琥珀号备件库位编号为B区四排九号';
const src = (entityType: string, entityId: string, projectId: string | null, field: string, version: number) => ({
  entityType, entityId, projectId, field, version,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface LocalTest {
  db: DatabaseSync;
  app: ReturnType<typeof createApiApp>['app'];
  bridge: RelayBridge;
  worker: { seen: RelayDispatchPayload[]; stop: () => Promise<void> };
  ownerToken: string;
  strangerToken: string;
}
function makeUser(db: DatabaseSync, username: string) {
  const user = createUser(db, { username, password: '{{SECRET_6k1fm0qa}}', role: 'member' });
  const token = createUserApiToken(db, { userId: user.id, name: `${username}-full`, scopes: ['full'], allowDirectWrite: true });
  return { user, token: token.plainToken };
}
function setup(): LocalTest {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = makeUser(db, 'wb040-owner');
  const stranger = makeUser(db, 'wb040-stranger');
  const sql = (q: string, ...p: Array<string | number | null>) => db.prepare(q).run(...p);
  const oid = owner.user.id;
  sql(`INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_iso', ?, 'ISOMULTI777777 玄武密室', 'private', 'isolated', ?, ?)`, oid, NOW, NOW);
  sql(`INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_norm', ?, '蓝鲸港项目FACT-ALPHA-7391', 'shared', 'normal', ?, ?)`, oid, NOW, NOW);
  sql(`INSERT INTO project_members (project_id, user_id, role, added_at) VALUES ('p_norm', ?, 'viewer', ?)`, stranger.user.id, NOW);
  sql(`INSERT INTO tasks (id, owner_id, project_id, title, status, created_at, updated_at) VALUES ('t_iso_allday', ?, 'p_iso', ?, 'todo', ?, ?)`, oid, ISO_TITLE, NOW, NOW);
  sql(`INSERT INTO events (id, owner_id, project_id, title, start_date, end_date, all_day, created_at, updated_at) VALUES ('e_iso_allday', ?, 'p_iso', ?, '2026-12-28', '2026-12-30', 1, ?, ?)`, oid, ISO_TITLE, NOW, NOW);
  sql(`INSERT INTO tasks (id, owner_id, project_id, title, status, created_at, updated_at) VALUES ('t_norm', ?, 'p_norm', ?, 'todo', ?, ?)`, oid, NORM_TITLE, NOW, NOW);
  sql(`INSERT INTO notes (id, owner_id, project_id, content, created_at, updated_at) VALUES ('n_norm', ?, NULL, ?, ?, ?)`, oid, NORM_NOTE, NOW, NOW);
  const bridge = new RelayBridge();
  const { app } = createApiApp({ db, relayBridge: bridge, relayAgentToken: RELAY_TOKEN });
  // 回环助手：持续 take 保持通道在线并即时回复，用于普通/无划词对照的真实派发收件核对。
  const seen: RelayDispatchPayload[] = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        const task = await bridge.take(0);
        if (!running) break;
        if (!task) {
          await sleep(10);
          continue;
        }
        seen.push(task);
        bridge.reply({ id: task.id, session: task.session, text: '【wb040回环】收到。' });
      } catch {
        if (!running) break;
        await sleep(10);
      }
    }
  })();
  const worker = {
    seen,
    stop: async () => {
      running = false;
      await Promise.race([loop, sleep(100)]);
    },
  };
  return { db, app, bridge, worker, ownerToken: owner.token, strangerToken: stranger.token };
}

async function teardown(t: LocalTest): Promise<void> {
  await t.worker.stop();
  await t.bridge.close();
  t.db.close();
}

async function waitForDispatch(t: LocalTest, count = 1, timeoutMs = 3_000): Promise<RelayDispatchPayload[]> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (t.worker.seen.length >= count) break;
    await sleep(15);
  }
  assert.equal(t.worker.seen.length, count, '回环收件数量不符');
  return t.worker.seen;
}
async function waitForJobsSettled(t: LocalTest, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = t.db.prepare(`SELECT COUNT(*) AS cnt FROM ai_jobs WHERE status IN ('queued', 'running')`).get() as { cnt: number };
    if (row.cnt === 0) break;
    await sleep(10);
  }
  await new Promise<void>((r) => setImmediate(r));
}
async function noDispatch(t: LocalTest, expected = 0): Promise<void> {
  await waitForJobsSettled(t);
  assert.equal(t.worker.seen.length, expected, '保护分支不得派发');
}
async function post(t: LocalTest, token: string, path: '/api/ai/chat' | '/api/ai/jobs', body: Record<string, unknown>) {
  const res = await t.app.request(`http://127.0.0.1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
function persistScan(t: LocalTest, scopeId: string): { chat: string; jobs: string } {
  return {
    chat: JSON.stringify(t.db.prepare('SELECT content, attachments_json FROM chat_messages WHERE scope_id = ?').all(scopeId)),
    jobs: JSON.stringify(t.db.prepare('SELECT detail, result_json FROM ai_jobs WHERE scope_id = ?').all(scopeId)),
  };
}
function assertNeutral(res: { status: number; body: Record<string, unknown> }, label: string): void {
  assert.equal(res.status, 422, `${label} 必须中性拒绝`);
  assert.equal(res.body.code, 'quote_source_unverified', label);
  assert.equal(res.body.error, NEUTRAL_NOTICE, `${label} 中性文案固定`);
  assert.equal(res.body.reply, undefined, `${label} 不得携带回复正文`);
}

test('wb040 D1/D2: 双入口（鼠标与快捷键同构载荷）缺来源划词一律中性保护', async () => {
  const t = setup();
  try {
    await t.bridge.take(0);
    for (const entry of ['mouse-toolbar', 'ctrl-i']) {
      const res = await post(t, t.ownerToken, '/api/ai/chat', {
        scopeId: 'global',
        message: `wb040-D1-${entry} 请解释`,
        uiContext: {
          view: entry === 'mouse-toolbar' ? 'calendar' : 'tasks',
          subView: entry === 'mouse-toolbar' ? 'month' : undefined,
          projectId: null,
          focusedEntityType: null,
          focusedEntityId: null,
          selectedQuote: ISO_TITLE,
        },
      });
      assertNeutral(res, `entry=${entry}`);
    }
    await noDispatch(t);
    const persisted = persistScan(t, 'global');
    assert.ok(!persisted.chat.includes(ISO_TITLE) && !persisted.chat.includes('wb040-D1'), '中性拒绝不得写对话');
    assert.ok(!persisted.jobs.includes(ISO_TITLE), '中性拒绝不得写作业');
  } finally {
    await teardown(t);
  }
});

test('wb040 D3: 可见隔离来源同步 200 固定提示、助手收件 0、仅固定回复落盘', async () => {
  const t = setup();
  try {
    await t.bridge.take(0);
    const res = await post(t, t.ownerToken, '/api/ai/chat', {
      scopeId: 'global',
      message: 'wb040-D3 请解释',
      uiContext: { view: 'calendar', projectId: null, selectedQuote: ISO_TITLE, selectedQuoteSource: src('event', 'e_iso_allday', 'p_iso', 'title', 1) },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.reply, ISOLATED_NOTICE);
    assert.equal(res.body.shortCircuited, true);
    await noDispatch(t);
    const persisted = persistScan(t, 'global');
    assert.ok(!persisted.chat.includes(ISO_TITLE) && !persisted.chat.includes('wb040-D3'), '固定提示路径不得落盘选文或提问');
    assert.ok(persisted.chat.includes(ISOLATED_NOTICE), '仅固定回复允许落盘');
  } finally {
    await teardown(t);
  }
});

test('wb040 D4: 可见隔离来源异步 202 完成态固定提示、零派发', async () => {
  const t = setup();
  try {
    await t.bridge.take(0);
    const res = await post(t, t.ownerToken, '/api/ai/jobs', {
      scopeId: 'global',
      message: 'wb040-D4 请解释',
      uiContext: { view: 'tasks', selectedQuote: ISO_TITLE, selectedQuoteSource: src('task', 't_iso_allday', 'p_iso', 'title', 1) },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.status, 'completed');
    assert.equal(res.body.stage, 'done');
    assert.equal(res.body.shortCircuited, true);
    assert.equal(res.body.detail, ISOLATED_NOTICE);
    await noDispatch(t);
    const persisted = persistScan(t, 'global');
    assert.ok(!persisted.chat.includes(ISO_TITLE) && !persisted.jobs.includes(ISO_TITLE), '异步固定提示不得落盘选文');
  } finally {
    await teardown(t);
  }
});

test('wb040 D5: 合法普通来源照常派发，收件仅注入实选片段与核实来源', async () => {
  const t = setup();
  try {
    await t.bridge.take(0);
    const res = await post(t, t.ownerToken, '/api/ai/chat', {
      scopeId: 'global',
      message: 'wb040-D5 请解释',
      uiContext: { view: 'notes', projectId: null, selectedQuote: NORM_NOTE, selectedQuoteSource: src('note', 'n_norm', null, 'content', 1) },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.notEqual(res.body.reply, ISOLATED_NOTICE);
    const [task] = await waitForDispatch(t);
    const text = JSON.stringify(task!.messages);
    assert.ok(text.includes(NORM_NOTE), '助手收件必须包含实选划词');
    assert.ok(text.includes('note:n_norm@1'), '助手收件必须携带核实后的来源');
    assert.ok(!text.includes(ISOLATED_NOTICE));
  } finally {
    await teardown(t);
  }
});

test('wb040 D6: 无划词与纯聊天路径完全不受影响（含权限拒绝原样）', async () => {
  const t = setup();
  try {
    await t.bridge.take(0);
    const res = await post(t, t.ownerToken, '/api/ai/chat', { scopeId: 'global', message: 'wb040-D6 纯聊天对照' });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    const [task] = await waitForDispatch(t);
    assert.ok(JSON.stringify(task!.messages).includes('wb040-D6 纯聊天对照'));
    const noChat = createUser(t.db, { username: 'wb040-nochat', password: '{{SECRET_6k1fm0qa}}', role: 'member', aiPolicy: { chat: false } });
    const noChatToken = createUserApiToken(t.db, { userId: noChat.id, name: 'wb040-nochat-full', scopes: ['full'], allowDirectWrite: true });
    const noPerm = await t.app.request('http://127.0.0.1/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${noChatToken.plainToken}` },
      body: JSON.stringify({ scopeId: 'global', message: 'wb040-D6 无权对照' }),
    });
    assert.equal(noPerm.status, 403);
    const forbidden = (await noPerm.json()) as Record<string, unknown>;
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.code, 'forbidden');
    await sleep(120);
    assert.equal(t.worker.seen.length, 1, '403 不得派发');
  } finally {
    await teardown(t);
  }
});

test('wb040 D7: 失效来源（版本过期/错配/无权/字段不符/非法作用域）中性保护', async () => {
  const t = setup();
  try {
    await t.bridge.take(0);
    const cases: Array<[string, Record<string, unknown>, string?]> = [
      ['版本过期', src('task', 't_iso_allday', 'p_iso', 'title', 2)],
      ['项目错配', src('task', 't_iso_allday', 'p_norm', 'title', 1)],
      ['字段不符', src('task', 't_iso_allday', 'p_iso', 'note', 1)],
      ['对象缺失', src('task', 't_missing', 'p_iso', 'title', 1)],
      ['文本不符', src('task', 't_iso_allday', 'p_iso', 'title', 1), 'ISO不在库中的伪造文本'],
    ];
    for (const [label, source, overrideQuote] of cases) {
      const res = await post(t, t.ownerToken, '/api/ai/chat', {
        scopeId: 'global',
        message: `wb040-D7-${label} 请解释`,
        uiContext: { view: 'tasks', selectedQuote: overrideQuote ?? ISO_TITLE, selectedQuoteSource: source },
      });
      assertNeutral(res, `case=${label}`);
    }
    // 无权来源：stranger 对共享普通项目可见，但对私有隔离项目无权 → 中性、不外发、不泄露差异。
    const strangerRes = await post(t, t.strangerToken, '/api/ai/chat', {
      scopeId: 'global',
      message: 'wb040-D7-stranger 请解释',
      uiContext: { view: 'tasks', selectedQuote: ISO_TITLE, selectedQuoteSource: src('task', 't_iso_allday', 'p_iso', 'title', 1) },
    });
    assertNeutral(strangerRes, '无权来源');
    // 非法作用域沿用权限拒绝，不写该作用域。
    const scopeRes = await post(t, t.ownerToken, '/api/ai/chat', {
      scopeId: 'project:p_iso',
      message: 'wb040-D7-scope 请解释',
      uiContext: { view: 'projects', selectedQuote: ISO_TITLE, selectedQuoteSource: src('task', 't_iso_allday', 'p_iso', 'title', 1) },
    });
    assert.equal(scopeRes.status, 403, '隔离项目作用域非法沿用权限拒绝');
    await noDispatch(t);
    const persisted = persistScan(t, 'global');
    assert.ok(!persisted.chat.includes('wb040-D7'), '失效来源不得落盘提问');
    assert.ok(!persisted.chat.includes('ISO不在库中的伪造文本'), '伪造文本不得落盘');
    const targetChatCnt = (t.db.prepare('SELECT COUNT(*) AS cnt FROM chat_messages WHERE scope_id = ?').get('project:p_iso') as { cnt: number }).cnt;
    const targetJobCnt = (t.db.prepare('SELECT COUNT(*) AS cnt FROM ai_jobs WHERE scope_id = ?').get('project:p_iso') as { cnt: number }).cnt;
    assert.equal(targetChatCnt, 0, '被拒目标作用域不得新增消息');
    assert.equal(targetJobCnt, 0, '被拒目标作用域不得新增作业');
  } finally {
    await teardown(t);
  }
});

test('wb040 D8: 客户端标志（页面 projectId/focusedEntity）无权替代出处，仍中性保护', async () => {
  const t = setup();
  try {
    await t.bridge.take(0);
    const res = await post(t, t.ownerToken, '/api/ai/chat', {
      scopeId: 'global',
      message: 'wb040-D8 请解释',
      uiContext: {
        view: 'calendar',
        projectId: 'p_iso',
        focusedEntityType: 'event',
        focusedEntityId: 'e_iso_allday',
        selectedQuote: ISO_TITLE,
      },
    });
    assertNeutral(res, '客户端标志');
    await noDispatch(t);
  } finally {
    await teardown(t);
  }
});

test('wb040 D9: 异步排队期间策略翻隔离、版本过期与主体失权复核均不派发且零敏感留存', async () => {
  const t = setup();
  const runQueuedCase = async (
    label: string,
    version: number,
    mutateBeforeDispatch: () => void
  ): Promise<{ status: string; detail: string; error_code: string; error_message: string }> => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    setAsyncDispatchGateForTest(() => gate);
    try {
      const res = await post(t, t.ownerToken, '/api/ai/jobs', {
        scopeId: 'global',
        message: `wb040-D9-${label} 请解释`,
        uiContext: { view: 'tasks', projectId: null, selectedQuote: NORM_TITLE, selectedQuoteSource: src('task', 't_norm', 'p_norm', 'title', version) },
      });
      assert.equal(res.status, 202, `${label} 初始合法普通对象应允许入队`);
      assert.equal(res.body.status, 'queued', `${label} 应处于 queued 状态`);
      assert.equal(t.worker.seen.length, 0, `${label} 派发前收件必须为 0`);
      mutateBeforeDispatch();
      release();
      await waitForJobsSettled(t);
      return t.db
        .prepare('SELECT status, detail, error_code, error_message FROM ai_jobs WHERE id = ?')
        .get(String(res.body.jobId)) as { status: string; detail: string; error_code: string; error_message: string };
    } finally {
      setAsyncDispatchGateForTest(null);
    }
  };
  try {
    await t.bridge.take(0);
    const isoJob = await runQueuedCase('iso', 1, () => {
      t.db.prepare(`UPDATE projects SET ai_scope_policy = 'isolated' WHERE id = 'p_norm'`).run();
    });
    assert.equal(isoJob.status, 'completed');
    assert.equal(isoJob.detail, ISOLATED_NOTICE);

    t.db.prepare(`UPDATE projects SET ai_scope_policy = 'normal' WHERE id = 'p_norm'`).run();
    const verJob = await runQueuedCase('ver', 1, () => {
      t.db.prepare(`UPDATE tasks SET version = version + 1 WHERE id = 't_norm'`).run();
    });
    assert.equal(verJob.status, 'failed');
    assert.equal(verJob.error_code, 'quote_source_unverified');
    assert.equal(verJob.error_message, NEUTRAL_NOTICE);

    const disabledJob = await runQueuedCase('disabled', 2, () => {
      t.db.prepare(`UPDATE users SET status = 'disabled' WHERE username = 'wb040-owner'`).run();
    });
    assert.equal(disabledJob.status, 'failed');
    assert.equal(disabledJob.error_code, 'forbidden');

    await noDispatch(t);
    const persisted = persistScan(t, 'global');
    assert.ok(!persisted.chat.includes(NORM_TITLE) && !persisted.jobs.includes(NORM_TITLE), '派发前复核不得落盘选文');
    assert.ok(!persisted.chat.includes('wb040-D9-') && !persisted.jobs.includes('wb040-D9-'), '派发前复核不得落盘提问');
  } finally {
    await teardown(t);
  }
});

test('wb040 D10(单列冲突): 旧无权断言期望剥引用后放行一次，新契约要求不外发', async () => {
  const t = setup();
  try {
    await t.bridge.take(0);
    const res = await post(t, t.strangerToken, '/api/ai/chat', {
      scopeId: 'global',
      message: 'wb040-D10 无权对照',
      uiContext: {
        view: 'projects',
        selectedQuote: 'p_iso 玄武密室进展',
        selectedQuoteSource: src('project', 'p_iso', 'p_iso', 'progress_summary', 1),
      },
    });
    // 旧断言（e795 首轮 quote-privacy）：剥引用、放行普通回环答复。
    // 新契约（仲裁规则4）：无法确认 → 中性提示、禁止静默转无引用聊天；裁定以不外发为准。
    // 旧断言保留于此作为失败证据，交主会话裁定后处置（不删改跳过）。
    assertNeutral(res, '旧无权断言冲突');
    await noDispatch(t);
  } finally {
    await teardown(t);
  }
});
