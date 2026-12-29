import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createApiApp } from '../src/app.js';
import { setAsyncDispatchGateForTest } from '../src/routes/ai.js';
import { RelayBridge, type RelayDispatchPayload } from '../src/ai/relay-bridge.js';
import { resolveQuoteGuard } from '../src/ai/quote-source.js';
import { buildGlobalAiContext, buildNaturalChineseSystemPrompt, hydrateUiContext } from '../src/ai/context-builder.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { ingestNewsBatch } from '../src/jobs/news-cache.js';
import { mapNewsRow } from '../src/routes/workspace-shared.js';
import {
  ISOLATED_QUOTE_NOTICE,
  QUOTE_SOURCE_UNVERIFIED_CODE,
  QUOTE_SOURCE_UNVERIFIED_NOTICE,
  type Actor,
} from '@workbench/shared';

const NOW = '2026-12-29T01:00:00.000Z';
const TODAY = '2026-12-29';
const TITLE = '可信新闻标题TITLE-TRUSTED-55';
const BODY = `开头段落 ${'导语内容'.repeat(12)} FACT-NEWS-BODY-101 paragraph two 结尾未选尾段SECRET-TAIL-OUTSIDE-QUOTE-9001`;
const QUOTE_BODY = 'FACT-NEWS-BODY-101 paragraph two';
const TRANS = `中文译文第一段 ${'译文背景'.repeat(12)} FACT-NEWS-TRANS-202 第二段 译文独有尾SECRET-TRANS-TAIL-8888`;
const QUOTE_TRANS = 'FACT-NEWS-TRANS-202 第二段';
const AI_TRANS_ITEM = 'AI缓存译文句 FACT-AI-TRANS-303 独立片段';
const SUMMARY = 'AI摘要标记SUMMARY-ONLY-7777 不应随选文外发';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeUser(db: DatabaseSync, username: string, moduleFlags?: Partial<Actor['moduleFlags']>) {
  const user = createUser(db, {
    username, password: '{{SECRET_6k1fm0qa}}', role: 'member', ...(moduleFlags ? { moduleFlags } : {}),
  });
  const token = createUserApiToken(db, { userId: user.id, name: `${username}-full`, scopes: ['full'], allowDirectWrite: true });
  return { user, token: token.plainToken };
}

function actorOf(userId: string, patch: Partial<Actor> = {}): Actor {
  return {
    userId, username: 'u', displayName: 'u', role: 'member', status: 'active',
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
    aiPolicy: { chat: true, directWrite: false, hostMemory: false, hostDocs: false, dailyLimit: 100, allowedModels: [] },
    authType: 'session', allowDirectWrite: false,
    ...patch,
  } as Actor;
}

function seedNews(db: DatabaseSync): void {
  ingestNewsBatch(db, [
    { id: 'news_a', title: TITLE, body: BODY, translation: TRANS, summary: SUMMARY, source: '可信源', url: 'https://example.org/news_a' },
    { id: 'news_b', title: '仅AI缓存译文资讯', body: `英文正文 ${QUOTE_BODY} 独有BODY-B-ONLY`, source: '可信源', url: 'https://example.org/news_b' },
  ], { now: NOW });
  db.prepare(`UPDATE news_items SET ai_cache_json = ? WHERE id = 'news_b'`).run(JSON.stringify({ translation: AI_TRANS_ITEM, summary: '缓存摘要' }));
}

function mappedOf(db: DatabaseSync, id: string) {
  const row = db
    .prepare('SELECT id, data_json, ai_cache_json, first_seen_at, last_seen_at FROM news_items WHERE id = ?')
    .get(id) as unknown as Parameters<typeof mapNewsRow>[0];
  return mapNewsRow(row);
}

const newsSrc = (entityId: string, field: string, version: number, projectId: string | null = null) => ({
  entityType: 'news', entityId, projectId, field, version,
});

async function fetchItem(app: ReturnType<typeof createApiApp>['app'], token: string, id: string) {
  const res = await app.request(`http://127.0.0.1/api/news/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { item: { id: string; version: number; body: string; translation: string; title: string } };
  return body.item;
}

async function takeTask(bridge: RelayBridge, timeoutMs = 2_000): Promise<RelayDispatchPayload> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const task = await bridge.take(0);
    if (task) return task;
    await sleep(10);
  }
  throw new Error('Timed out waiting for relay task');
}

test('wb040-news N1: /api/news 与详情返回内容 version（正整数），用户状态变化不改变 version', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const reader = makeUser(db, 'newsq-n1-reader');
  const bridge = new RelayBridge();
  const { app } = createApiApp({ db, relayBridge: bridge });
  try {
    seedNews(db);
    const listRes = await app.request('http://127.0.0.1/api/news', { headers: { authorization: `Bearer ${reader.token}` } });
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as { items: Array<{ id: string; version: number }> };
    const a = list.items.find((i) => i.id === 'news_a');
    const b = list.items.find((i) => i.id === 'news_b');
    assert.ok(a && b);
    assert.ok(Number.isInteger(a.version) && a.version >= 1);
    const detailA = await fetchItem(app, reader.token, 'news_a');
    const detailB = await fetchItem(app, reader.token, 'news_b');
    assert.equal(detailA.version, a.version);
    assert.equal(detailB.translation, AI_TRANS_ITEM);

    const stateRes = await app.request('http://127.0.0.1/api/news/news_a/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${reader.token}` },
      body: JSON.stringify({ favorite: true, read: true }),
    });
    assert.equal(stateRes.status, 200);
    assert.equal((await fetchItem(app, reader.token, 'news_a')).version, detailA.version);
  } finally {
    await bridge.close();
    db.close();
  }
});

test('wb040-news N2: resolveQuoteGuard 放行对应正文/译文，拦截跨字段/非白名单字段/归属/版本/文本错配', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    seedNews(db);
    const actor = actorOf('usr_reader');
    const mA = mappedOf(db, 'news_a');
    const mB = mappedOf(db, 'news_b');
    assert.ok(Number.isInteger(mA.version) && mA.version >= 1);

    const allowBody = resolveQuoteGuard(db, actor, {
      selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', mA.version),
    });
    assert.equal(allowBody.action, 'allow');
    if (allowBody.action === 'allow') {
      assert.equal(allowBody.verified.label, `news:news_a@${mA.version}#body`);
      assert.equal(allowBody.verified.projectId, null);
      assert.equal(allowBody.verified.quote, QUOTE_BODY);
      assert.equal(allowBody.verified.title, TITLE);
    }
    for (const [id, text, version] of [
      ['news_a', QUOTE_TRANS, mA.version],
      ['news_b', 'FACT-AI-TRANS-303', mB.version],
    ] as const) {
      const res = resolveQuoteGuard(db, actor, {
        selectedQuote: text, selectedQuoteSource: newsSrc(id, 'translation', version),
      });
      assert.equal(res.action, 'allow', `${id} translation 应放行`);
    }

    const neutralCases: Array<[string, { selectedQuote: string; selectedQuoteSource?: unknown }]> = [
      ['正文文本冒充译文', { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'translation', mA.version) }],
      ['译文文本冒充正文', { selectedQuote: QUOTE_TRANS, selectedQuoteSource: newsSrc('news_a', 'body', mA.version) }],
      ['title 字段不可选', { selectedQuote: '可信新闻标题', selectedQuoteSource: newsSrc('news_a', 'title', mA.version) }],
      ['summary 字段不可选', { selectedQuote: 'AI摘要标记SUMMARY-ONLY-7777', selectedQuoteSource: newsSrc('news_a', 'summary', mA.version) }],
      ['overview 字段不可选', { selectedQuote: 'x', selectedQuoteSource: newsSrc('news_a', 'overview', mA.version) }],
      ['notes 字段不可选', { selectedQuote: 'x', selectedQuoteSource: newsSrc('news_a', 'notes', mA.version) }],
      ['content 别名不接受', { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'content', mA.version) }],
      ['projectId 非空错配', { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', mA.version, 'p_fake') }],
      ['版本过期', { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', mA.version + 1) }],
      ['version 为 0', { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', 0) }],
      ['version 非整数', { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', 1.5) }],
      ['version 缺失', { selectedQuote: QUOTE_BODY, selectedQuoteSource: { entityType: 'news', entityId: 'news_a', projectId: null, field: 'body' } }],
      ['文本不在库', { selectedQuote: '伪造的不存在句子XYZ', selectedQuoteSource: newsSrc('news_a', 'body', mA.version) }],
      ['记录不存在', { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_missing', 'body', 1) }],
      ['超长 2001 字', { selectedQuote: '超'.repeat(2001), selectedQuoteSource: newsSrc('news_a', 'body', mA.version) }],
      ['缺 source', { selectedQuote: QUOTE_BODY }],
    ];
    for (const [label, ui] of neutralCases) {
      const res = resolveQuoteGuard(db, actor, ui);
      assert.equal(res.action, 'neutral', label);
      assert.equal(res.action === 'neutral' && res.code, QUOTE_SOURCE_UNVERIFIED_CODE, label);
      assert.equal(res.action === 'neutral' && res.message, QUOTE_SOURCE_UNVERIFIED_NOTICE, label);
    }
    assert.equal(resolveQuoteGuard(db, actor, {}).action, 'none');
  } finally {
    db.close();
  }
});

test('wb040-news N3: 按当前用户 news.read 权限核验（模块关/访客/停用/受限令牌均中性）', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    seedNews(db);
    const v = mappedOf(db, 'news_a').version;
    const ui = { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', v) };
    const base = actorOf('usr_r');

    assert.equal(resolveQuoteGuard(db, base, ui).action, 'allow');
    const off = actorOf('usr_r', { moduleFlags: { calendar: true, news: false, learning: true, apps: true } });
    assert.equal(resolveQuoteGuard(db, off, ui).action, 'neutral');
    assert.equal(resolveQuoteGuard(db, actorOf('usr_g', { role: 'guest', moduleFlags: { calendar: false, news: true, learning: false, apps: false } }), ui).action, 'neutral');
    assert.equal(resolveQuoteGuard(db, actorOf('usr_d', { status: 'disabled' }), ui).action, 'neutral');
    assert.equal(resolveQuoteGuard(db, actorOf('usr_t', { authType: 'token', tokenScopes: ['agent:read'] }), ui).action, 'neutral');
    assert.equal(resolveQuoteGuard(db, actorOf('usr_w', { authType: 'token', tokenScopes: ['widget:rw'] }), ui).action, 'neutral');
    assert.equal(resolveQuoteGuard(db, actorOf('usr_full', { authType: 'token', tokenScopes: ['full'] }), ui).action, 'allow');
  } finally {
    db.close();
  }
});

test('wb040-news N4: 正文/译文/版本变化与记录删除使旧来源失效，新闻永不走 isolated 分支', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    seedNews(db);
    const actor = actorOf('usr_r');
    const v1 = mappedOf(db, 'news_a').version;
    const ui = { selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', v1) };
    assert.equal(resolveQuoteGuard(db, actor, ui).action, 'allow');

    // 正文改写即使保留原选文片段，版本变化也使旧来源失效。
    const row = db.prepare(`SELECT data_json FROM news_items WHERE id = 'news_a'`).get() as { data_json: string };
    const d = JSON.parse(row.data_json) as Record<string, unknown>;
    d.body = `${String(d.body)} 追加改写句`;
    db.prepare(`UPDATE news_items SET data_json = ? WHERE id = 'news_a'`).run(JSON.stringify(d));
    assert.equal(resolveQuoteGuard(db, actor, ui).action, 'neutral');
    const v2 = mappedOf(db, 'news_a').version;
    assert.notEqual(v2, v1);
    assert.equal(resolveQuoteGuard(db, actor, { ...ui, selectedQuoteSource: newsSrc('news_a', 'body', v2) }).action, 'allow');

    // data.translation 优先于 ai.translation；无 data 译文时 ai_cache_json 译文更新使旧版本失效。
    const bV1 = mappedOf(db, 'news_b').version;
    const aiUpd = { translation: '全新AI译文内容TRANS-NEW' };
    db.prepare(`UPDATE news_items SET ai_cache_json = ? WHERE id = 'news_b'`).run(JSON.stringify(aiUpd));
    assert.equal(resolveQuoteGuard(db, actor, { selectedQuote: 'FACT-AI-TRANS-303', selectedQuoteSource: newsSrc('news_b', 'translation', bV1) }).action, 'neutral');
    assert.equal(resolveQuoteGuard(db, actor, { selectedQuote: '全新AI译文内容TRANS-NEW', selectedQuoteSource: newsSrc('news_b', 'translation', bV1) }).action, 'neutral');
    const bV2 = mappedOf(db, 'news_b').version;
    assert.notEqual(bV2, bV1);
    assert.equal(resolveQuoteGuard(db, actor, { selectedQuote: '全新AI译文内容TRANS-NEW', selectedQuoteSource: newsSrc('news_b', 'translation', bV2) }).action, 'allow');

    db.prepare(`DELETE FROM news_items WHERE id = 'news_a'`).run();
    assert.equal(resolveQuoteGuard(db, actor, ui).action, 'neutral');
  } finally {
    db.close();
  }
});

test('wb040-news N5: hydrateUiContext 仅注入核实选文与可信标题，不带全文/摘要/其他字段', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    seedNews(db);
    const actor = actorOf('usr_r');
    const v = mappedOf(db, 'news_a').version;
    const guard = resolveQuoteGuard(db, actor, {
      selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', v),
    });
    assert.equal(guard.action, 'allow');
    const verifiedQuote = guard.action === 'allow' ? guard.verified : null;

    const ui = { view: 'news', focusedEntityType: 'news' as const, focusedEntityId: 'news_a', projectId: null, selectedQuote: QUOTE_BODY };
    const unverified = hydrateUiContext(db, actor, ui, { isGlobalScope: true, todayYmd: TODAY });
    assert.equal(unverified?.selectedQuote, undefined);

    const hydrated = hydrateUiContext(db, actor, ui, { isGlobalScope: true, todayYmd: TODAY, verifiedQuote });
    assert.equal(hydrated?.selectedQuote, QUOTE_BODY);
    assert.equal(hydrated?.quoteTitle, TITLE);
    assert.equal(hydrated?.news, undefined, '新闻选文派发不得顺带注入新闻摘要列表');
    const prompt = buildNaturalChineseSystemPrompt(buildGlobalAiContext(db, actor, TODAY), {
      hydrated, allowDirectWrite: false, enableToolQueries: true,
    });
    assert.ok(prompt.includes(QUOTE_BODY));
    assert.ok(prompt.includes(TITLE));
    assert.ok(prompt.includes(`news:news_a@${v}#body`));
    assert.ok(!prompt.includes('SECRET-TAIL-OUTSIDE-QUOTE-9001'), '不得外发未选正文尾部');
    assert.ok(!prompt.includes('SECRET-TRANS-TAIL-8888'), '不得外发译文内容');
    assert.ok(!prompt.includes('SUMMARY-ONLY-7777'), '不得外发 AI 摘要');

    // 普通非选词界面水合：有 news.read 保留既有资讯摘要注入；无 news.read 不注入。
    const plainUi = { view: 'news', focusedEntityType: 'news' as const, focusedEntityId: 'news_a', projectId: null };
    assert.equal(hydrateUiContext(db, actor, plainUi, { isGlobalScope: true, todayYmd: TODAY })?.news?.length, 1);
    const noNewsActor = actorOf('usr_off', { moduleFlags: { calendar: true, news: false, learning: true, apps: true } });
    assert.equal(hydrateUiContext(db, noNewsActor, plainUi, { isGlobalScope: true, todayYmd: TODAY })?.news, undefined);
  } finally {
    db.close();
  }
});

test('wb040-news N6: 同步/异步路由核验、隔离作用域与中性零外发、异步派发前开关与版本复核', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const reader = makeUser(db, 'newsq-n6-reader');
  const offUser = makeUser(db, 'newsq-n6-off', { news: false });
  db.prepare(
    `INSERT INTO projects (id, owner_id, name, visibility, ai_scope_policy, created_at, updated_at) VALUES ('p_iso_nq', ?, '隔离项目', 'private', 'isolated', ?, ?)`
  ).run(reader.user.id, NOW, NOW);
  const bridge = new RelayBridge();
  const { app } = createApiApp({ db, relayBridge: bridge });
  const post = async (token: string, path: '/api/ai/chat' | '/api/ai/jobs', body: Record<string, unknown>) => {
    const res = await app.request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const countRows = (table: 'chat_messages' | 'ai_jobs'): number =>
    (db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number }).cnt;

  try {
    seedNews(db);
    await bridge.take(0);
    const v = mappedOf(db, 'news_a').version;
    const offNewsRes = await app.request('http://127.0.0.1/api/news', { headers: { authorization: `Bearer ${offUser.token}` } });
    assert.equal(offNewsRes.status, 403, '无 news.read 用户读取 /api/news 为 403');

    // 1. 同步双路由中性保护：缺来源、跨字段、模块关闭（news.read 丧失）；零落盘零外发。
    const negativeBodies: Array<[string, Record<string, unknown>]> = [
      ['缺来源', { scopeId: 'global', message: 'NQ-NEG-NOSRC', uiContext: { view: 'news', selectedQuote: QUOTE_BODY } }],
      ['跨字段伪造', { scopeId: 'global', message: 'NQ-NEG-XFIELD', uiContext: { view: 'news', selectedQuote: QUOTE_TRANS, selectedQuoteSource: newsSrc('news_a', 'body', v) } }],
      ['过期版本', { scopeId: 'global', message: 'NQ-NEG-VER', uiContext: { view: 'news', selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', v + 1) } }],
    ];
    for (const path of ['/api/ai/chat', '/api/ai/jobs'] as const) {
      for (const [label, body] of negativeBodies) {
        const res = await post(reader.token, path, body);
        assert.equal(res.status, 422, `${path} ${label}`);
        assert.equal(res.body.code, QUOTE_SOURCE_UNVERIFIED_CODE);
        assert.equal(res.body.error, QUOTE_SOURCE_UNVERIFIED_NOTICE);
      }
      // 目标作用域为隔离项目：沿用权限拒绝 403，即使来源合法也不写入。
      const isoScope = await post(reader.token, path, {
        scopeId: 'project:p_iso_nq',
        message: 'NQ-ISO-SCOPE',
        uiContext: { view: 'news', selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', v) },
      });
      assert.equal(isoScope.status, 403, `${path} 隔离作用域应 403`);
    }
    for (const path of ['/api/ai/chat', '/api/ai/jobs'] as const) {
      const noPerm = await post(offUser.token, path, {
        scopeId: 'global', message: 'NQ-OFF-USER',
        uiContext: { view: 'news', selectedQuote: QUOTE_BODY, selectedQuoteSource: newsSrc('news_a', 'body', v) },
      });
      assert.equal(noPerm.status, 422, `无 news.read 用户划词应中性 422 (${path})`);
      assert.equal(noPerm.body.code, QUOTE_SOURCE_UNVERIFIED_CODE);
      assert.equal(noPerm.body.reply, undefined);
    }
    assert.equal(countRows('chat_messages'), 0, '同步中性保护零对话落盘');
    assert.equal(countRows('ai_jobs'), 0, '同步中性保护零作业落盘');
    assert.equal(await bridge.take(0), null, '同步中性保护零派发');

    // 2. 同步合法正文选文：派发仅含可信标题与实选选文（伪造标题与未选正文不外发）。
    const okSyncP = post(reader.token, '/api/ai/chat', {
      scopeId: 'global', message: 'NQ-SYNC-OK 请解释',
      uiContext: {
        view: 'news', focusedEntityType: 'news', focusedEntityId: 'news_a', selectedQuote: QUOTE_BODY,
        selectedQuoteSource: { ...newsSrc('news_a', 'body', v), title: 'FAKE-TITLE-FROM-CLIENT' },
      },
    });
    const syncTask = await takeTask(bridge);
    const syncText = JSON.stringify(syncTask.messages);
    assert.ok(syncText.includes(QUOTE_BODY));
    assert.ok(syncText.includes(TITLE), '派发应携带可信标题');
    assert.ok(!syncText.includes('FAKE-TITLE-FROM-CLIENT'), '不得采用客户端伪造标题');
    assert.ok(!syncText.includes('SECRET-TAIL-OUTSIDE-QUOTE-9001'), '全文章正文不得外发');
    assert.ok(!syncText.includes('SUMMARY-ONLY-7777'), '摘要不得外发');
    bridge.reply({ id: syncTask.id, session: syncTask.session, text: '同步收到。' });
    const okSync = await okSyncP;
    assert.equal(okSync.status, 200);
    assert.equal(okSync.body.ok, true);

    // 3. 异步合法 AI 缓存译文选文：派发前复核放行并仅带标题与译文选文。
    const itemB = await fetchItem(app, reader.token, 'news_b');
    const okAsyncP = post(reader.token, '/api/ai/jobs', {
      scopeId: 'global', message: 'NQ-ASYNC-OK 请解释',
      uiContext: {
        view: 'news', focusedEntityType: 'news', focusedEntityId: 'news_b', selectedQuote: 'FACT-AI-TRANS-303',
        selectedQuoteSource: newsSrc('news_b', 'translation', itemB.version),
      },
    });
    const okAsync = await okAsyncP;
    assert.equal(okAsync.status, 202);
    assert.equal(okAsync.body.status, 'queued');
    const asyncTask = await takeTask(bridge);
    const asyncText = JSON.stringify(asyncTask.messages);
    assert.ok(asyncText.includes('FACT-AI-TRANS-303') && asyncText.includes('仅AI缓存译文资讯'));
    assert.ok(!asyncText.includes('独有BODY-B-ONLY'), '英文正文不得随译文选文外发');
    bridge.reply({ id: asyncTask.id, session: asyncTask.session, text: '异步收到。' });
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const r = await app.request(`http://127.0.0.1/api/ai/jobs/${String(okAsync.body.jobId)}`, {
        headers: { authorization: `Bearer ${reader.token}` },
      });
      const j = (await r.json()) as { job: { status: string } };
      if (j.job.status === 'completed') break;
      await sleep(15);
    }

    // 4. 异步排队期间：切掉新闻开关 / 更新正文版本，派发前复核中性失败且零外发零敏感留存。
    const originalFlags = (db.prepare(`SELECT module_flags_json FROM users WHERE id = ?`).get(reader.user.id) as { module_flags_json: string }).module_flags_json;
    const runQueuedInvalid = async (
      label: string, token: string, msgMarker: string, quote: string, field: string, version: number, mutate: () => void
    ) => {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      setAsyncDispatchGateForTest(() => gate);
      try {
        const enq = await post(token, '/api/ai/jobs', {
          scopeId: 'global', message: msgMarker,
          uiContext: { view: 'news', selectedQuote: quote, selectedQuoteSource: newsSrc('news_a', field, version) },
        });
        assert.equal(enq.status, 202, `${label} 初始合法应入队`);
        assert.equal(enq.body.status, 'queued');
        mutate();
        release();
        const jobId = String(enq.body.jobId);
        const start = Date.now();
        let row: { status: string; detail: string; error_code: string; error_message: string } | undefined;
        while (Date.now() - start < 3_000) {
          row = db.prepare('SELECT status, detail, error_code, error_message FROM ai_jobs WHERE id = ?').get(jobId) as typeof row;
          if (row && row.status !== 'queued' && row.status !== 'running') break;
          await sleep(15);
        }
        await sleep(30);
        assert.equal(row?.status, 'failed', `${label} 复核后应失败`);
        assert.equal(row?.error_code, QUOTE_SOURCE_UNVERIFIED_CODE, label);
        assert.equal(row?.error_message, QUOTE_SOURCE_UNVERIFIED_NOTICE, label);
        assert.equal(row?.detail, QUOTE_SOURCE_UNVERIFIED_NOTICE);
        assert.ok(!(await bridge.take(0)), `${label} 复核失败不得派发`);
        const chatDump = JSON.stringify(db.prepare('SELECT content FROM chat_messages').all());
        assert.ok(!chatDump.includes(msgMarker) && !chatDump.includes(quote), `${label} 提问与选文不得落盘 chat_messages`);
        const jobDump = JSON.stringify(db.prepare('SELECT detail, result_json, error_message FROM ai_jobs WHERE id = ?').all(jobId));
        assert.ok(!jobDump.includes(msgMarker) && !jobDump.includes(quote), `${label} 提问与选文不得留存 job 结果`);
      } finally {
        setAsyncDispatchGateForTest(null);
      }
    };
    const freshV = mappedOf(db, 'news_a').version;
    await runQueuedInvalid('排队中关新闻开关', reader.token, 'NQ-ASYNC-OFF-MARK', QUOTE_BODY, 'body', freshV, () => {
      db.prepare(`UPDATE users SET module_flags_json = ? WHERE id = ?`).run(
        JSON.stringify({ calendar: true, news: false, learning: true, apps: true }), reader.user.id
      );
    });
    db.prepare(`UPDATE users SET module_flags_json = ? WHERE id = ?`).run(originalFlags, reader.user.id);

    await runQueuedInvalid('排队中正文更新版本过期', reader.token, 'NQ-ASYNC-VER-MARK', QUOTE_BODY, 'body', freshV, () => {
      const cur = JSON.parse((db.prepare(`SELECT data_json FROM news_items WHERE id = 'news_a'`).get() as { data_json: string }).data_json) as Record<string, unknown>;
      cur.body = `${String(cur.body)} NEW-REV-APPENDED`;
      db.prepare(`UPDATE news_items SET data_json = ? WHERE id = 'news_a'`).run(JSON.stringify(cur));
    });
    assert.notEqual(ISOLATED_QUOTE_NOTICE, QUOTE_SOURCE_UNVERIFIED_NOTICE);
  } finally {
    setAsyncDispatchGateForTest(null);
    await bridge.close();
    db.close();
  }
});
