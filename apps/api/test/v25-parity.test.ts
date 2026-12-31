import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiApp } from '../src/app.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import type { NewsFetchFn } from '../src/jobs/news-sources.js';

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function addDaysYmd(baseYmd: string, delta: number): string {
  return new Date(Date.parse(`${baseYmd}T00:00:00Z`) + delta * 86400_000).toISOString().slice(0, 10);
}

async function postAction(
  app: ReturnType<typeof createApiApp>['app'],
  token: string,
  actionName: string,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const res = await app.request(`http://127.0.0.1/api/actions/${actionName}`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ via: 'web', payload }),
  });
  assert.equal(res.status, 200, `Action ${actionName} failed with ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

test('V2.5 Parity: Daily Learning GET/progress/vault/ask/retry + capability restriction', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'pass-sa-123', role: 'super_admin' });
  const member = createUser(db, { username: 'mem', password: 'pass-mem-123', role: 'member' });
  const tokSa = createUserApiToken(db, { userId: sa.id, name: 'sa-full', scopes: ['full'], allowDirectWrite: true });
  const tokMem = createUserApiToken(db, { userId: member.id, name: 'mem-full', scopes: ['full'], allowDirectWrite: true });
  const { app, relayBridge } = createApiApp({ db });

  try {
    const seedRes = await app.request('http://127.0.0.1/api/onboarding/seed-demo', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
    });
    assert.equal(seedRes.status, 200);

    // 1. GET /api/learning returns today, status, default settings + backwards-compatible days
    const learnRes = await app.request('http://127.0.0.1/api/learning', {
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(learnRes.status, 200);
    const learnBody = (await learnRes.json()) as {
      ok: boolean;
      today: string;
      status: string;
      settings: { enabled: boolean; minutes: string; explore: string };
      days: Array<{
        day: string;
        status: string;
        article: { title: string } | null;
        progress: Record<string, unknown>;
      }>;
    };
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(learnBody.ok, true);
    assert.equal(learnBody.today, today);
    assert.equal(learnBody.status, '已发布');
    assert.deepEqual(learnBody.settings, { enabled: true, minutes: '6–10', explore: '混合' });
    assert.equal(learnBody.days.length, 4);
    const day = learnBody.days[0]!.day;
    const articleTitle = learnBody.days[0]!.article?.title ?? '';

    // Custom user_settings learning block is honored
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'learning', ?, ?)
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json`
    ).run(sa.id, JSON.stringify({ enabled: false, minutes: '3–5', explore: '熟悉' }), new Date().toISOString());
    const learnRes2 = await app.request('http://127.0.0.1/api/learning', {
      headers: bearer(tokSa.plainToken),
    });
    const learnBody2 = (await learnRes2.json()) as { settings: { enabled: boolean; minutes: string; explore: string } };
    assert.deepEqual(learnBody2.settings, { enabled: false, minutes: '3–5', explore: '熟悉' });

    // Frontend alias shape (duration + English explore slug) is normalized
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'learning', ?, ?)
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json`
    ).run(sa.id, JSON.stringify({ duration: '11-15', explore: 'cross' }), new Date().toISOString());
    const learnRes3 = await app.request('http://127.0.0.1/api/learning', {
      headers: bearer(tokSa.plainToken),
    });
    const learnBody3 = (await learnRes3.json()) as { settings: { enabled: boolean; minutes: string; explore: string } };
    assert.deepEqual(learnBody3.settings, { enabled: true, minutes: '11–15', explore: '跨界' });

    // 2. Progress merges read/favorite/skip/rating/answers/hints/note/notes/vaultSaved
    const progRes = await app.request(
      `http://127.0.0.1/api/learning/${encodeURIComponent(day)}/progress`,
      {
        method: 'POST',
        headers: authHeaders(tokSa.plainToken),
        body: JSON.stringify({
          read: true,
          favorite: true,
          skipped: false,
          rating: '合适',
          answers: { '0': 1 },
          hints: { '0': true },
          note: '双活要点已掌握',
          notes: [{ id: 'n1', quote: '第三方仲裁', text: '仲裁节点在第三故障域', createdAt: '2026-12-24T00:00:00Z' }],
          vaultSaved: false,
        }),
      }
    );
    assert.equal(progRes.status, 200);
    const progBody = (await progRes.json()) as { progress: Record<string, unknown> };
    assert.equal(progBody.progress.read, true);
    assert.equal(progBody.progress.favorite, true);
    assert.equal(progBody.progress.skipped, false);
    assert.equal(progBody.progress.rating, '合适');
    assert.deepEqual(progBody.progress.answers, { '0': 1 });
    assert.deepEqual(progBody.progress.hints, { '0': true });
    assert.equal(progBody.progress.note, '双活要点已掌握');
    const notes = progBody.progress.notes as Array<{ id: string; quote?: string; text: string; createdAt: string }>;
    assert.equal(notes.length, 1);
    assert.equal(notes[0]!.id, 'n1');
    assert.equal(notes[0]!.quote, '第三方仲裁');
    assert.equal(notes[0]!.text, '仲裁节点在第三故障域');
    assert.equal(progBody.progress.vaultSaved, false);

    const badRatingRes = await app.request(
      `http://127.0.0.1/api/learning/${encodeURIComponent(day)}/progress`,
      {
        method: 'POST',
        headers: authHeaders(tokSa.plainToken),
        body: JSON.stringify({ rating: '太难' }),
      }
    );
    assert.equal(badRatingRes.status, 400);

    // 3. Vault note creation via actionEngine (category = 学习笔记)
    const vaultRes = await app.request(
      `http://127.0.0.1/api/learning/${encodeURIComponent(day)}/vault`,
      {
        method: 'POST',
        headers: bearer(tokSa.plainToken),
      }
    );
    assert.equal(vaultRes.status, 200);
    const vaultBody = (await vaultRes.json()) as {
      ok: boolean;
      note: { id: string; category: string; content: string };
      progress: Record<string, unknown>;
    };
    assert.equal(vaultBody.ok, true);
    assert.equal(vaultBody.note.category, '学习笔记');
    assert.match(vaultBody.note.content, new RegExp(articleTitle.slice(0, 8)));
    assert.match(vaultBody.note.content, /双活要点已掌握/);
    assert.equal(vaultBody.progress.vaultSaved, true);

    const notesRes = await app.request('http://127.0.0.1/api/notes', {
      headers: bearer(tokSa.plainToken),
    });
    const notesBody = (await notesRes.json()) as { notes: Array<{ id: string; category: string }> };
    assert.ok(notesBody.notes.some((n) => n.id === vaultBody.note.id && n.category === '学习笔记'));

    // 4. Ask offline -> honest 503 relay_offline
    const askOfflineRes = await app.request('http://127.0.0.1/api/learning/ask', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ day, question: '双活仲裁的核心作用是什么？', quote: '第三方仲裁' }),
    });
    assert.equal(askOfflineRes.status, 503);
    const askOfflineBody = (await askOfflineRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(askOfflineBody.ok, false);
    assert.equal(askOfflineBody.code, 'relay_offline');
    assert.equal(askOfflineBody.error, 'AI 助手当前离线，暂无法发起文章问答，请检查通道连接。');

    // 5. Retry returns honest local status
    const retryRes = await app.request('http://127.0.0.1/api/learning/retry', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
    });
    assert.equal(retryRes.status, 200);
    const retryBody = (await retryRes.json()) as {
      ok: boolean;
      status: string;
      skipped: boolean;
      skippedReason?: string;
      generated: number;
      message: string;
    };
    assert.equal(retryBody.ok, true);
    assert.equal(retryBody.status, 'skipped');
    assert.equal(retryBody.skipped, true);
    assert.equal(retryBody.skippedReason, 'relay_offline');
    assert.equal(retryBody.generated, 0);
    assert.match(retryBody.message, /离线/);

    // 6. Online ask with member token: capabilityMode MUST be hard-enforced to restricted
    const memberArticle = {
      title: '会员每日一知测试文章',
      category: '测试',
      summary: '用于验证会员问答能力限制',
      content: '## 正文\n\n这是一篇测试文章，讲讲第三方仲裁。',
    };
    db.prepare(
      `INSERT INTO learning_days (user_id, day, article_json, progress_json, status)
       VALUES (?, ?, ?, '{}', 'ready')`
    ).run(member.id, today, JSON.stringify(memberArticle));

    const workerPromise = (async () => {
      const task = await relayBridge.take(3000);
      assert.ok(task, 'Expected relay worker to receive learning ask task');
      relayBridge.reply({
        id: task.id,
        session: task.session,
        text: '第三方仲裁节点用于在站点心跳中断时防止脑裂。',
      });
      return task;
    })();
    const askOnlineRes = await app.request('http://127.0.0.1/api/learning/ask', {
      method: 'POST',
      headers: authHeaders(tokMem.plainToken),
      body: JSON.stringify({ day: today, question: '仲裁节点有什么用？' }),
    });
    const dispatched = await workerPromise;
    assert.equal(askOnlineRes.status, 200);
    const askOnlineBody = (await askOnlineRes.json()) as { ok: boolean; reply: string };
    assert.equal(askOnlineBody.ok, true);
    assert.match(askOnlineBody.reply, /防止脑裂/);
    assert.equal(dispatched.capabilityMode, 'restricted');
    assert.equal(dispatched.tools, 0);
    assert.equal(dispatched.skipMemory, true);
  } finally {
    relayBridge.close();
    db.close();
  }
});

test('V2.5 Parity: News list/detail/state/archive-note/chat/refresh + 4-tile stats', async (t) => {
  // Pin clock to 20:00 Beijing time (outside 10:00-17:00 news AI window) so the
  // refresh contract never depends on the wall clock or runner timezone.
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-29T12:00:00.000Z') });
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'pass-sa-123', role: 'super_admin' });
  const tokSa = createUserApiToken(db, { userId: sa.id, name: 'sa-full', scopes: ['full'], allowDirectWrite: true });
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-v25-news-'));
  const newsCacheDir = join(tmpDir, 'cache');
  mkdirSync(newsCacheDir, { recursive: true });
  writeFileSync(
    join(newsCacheDir, 'news-sources.json'),
    JSON.stringify({
      defaults: false,
      sources: [{ name: '离线测试源', url: 'https://offline.example/v25-rss', category: '科技与职业' }],
    })
  );
  let fetchCount = 0;
  const newsFetchFn: NewsFetchFn = async (url) => {
    fetchCount += 1;
    if (url !== 'https://offline.example/v25-rss') throw new Error(`unexpected fetch url: ${url}`);
    const xml =
      '<?xml version="1.0"?><rss version="2.0"><channel><title>离线源</title>' +
      '<item><title>离线刷新测试资讯</title><link>https://offline.example/v25-news-1</link>' +
      '<pubDate>Mon, 28 Dec 2026 02:00:00 GMT</pubDate><description>离线抓取正文</description></item>' +
      '</channel></rss>';
    return new Response(xml, { status: 200 });
  };
  const { app, relayBridge } = createApiApp({ db, newsFetchFn, newsCacheDir });
  const savedDelivery = process.env.WB_NEWS_DELIVERY;
  const savedNewsDir = process.env.NEWS_DIR;
  const savedBuiltin = process.env.WB_NEWS_BUILTIN_SOURCES;

  try {
    delete process.env.NEWS_DIR;
    delete process.env.WB_NEWS_BUILTIN_SOURCES;
    const seedRes = await app.request('http://127.0.0.1/api/onboarding/seed-demo', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
    });
    assert.equal(seedRes.status, 200);

    const ts = new Date().toISOString();
    const insertNews = db.prepare(
      `INSERT INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?)`
    );
    insertNews.run('n_proc', JSON.stringify({ title: '处理中的新闻' }), JSON.stringify({ status: 'processing' }), ts, ts);
    insertNews.run('n_failed', JSON.stringify({ title: '失败的新闻' }), JSON.stringify({ status: 'failed' }), ts, ts);
    insertNews.run('n_pending', JSON.stringify({ title: '待处理新闻' }), JSON.stringify({}), ts, ts);
    insertNews.run(
      'n_rich',
      JSON.stringify({
        title: '富文本新闻',
        source: '测试源',
        category: 'AI 与算力',
        url: 'https://example.com/rich',
        publishedAt: ts,
        body: '这是完整正文内容',
        tags: ['AI', '存储'],
        image: 'cover.png',
      }),
      JSON.stringify({ summary: '富文本摘要', overview: '富文本概述', analysis: '富文本分析', valueScore: 88 }),
      ts,
      ts
    );

    // 1. GET /api/news: backwards-compatible fields + new fields + stats + status
    const newsRes = await app.request('http://127.0.0.1/api/news', {
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(newsRes.status, 200);
    const newsBody = (await newsRes.json()) as {
      ok: boolean;
      items: Array<Record<string, unknown>>;
      stats: { total: number; summarized: number; pending: number; processing: number; failed: number };
      status: { deliveryDisabled: boolean; lastUpdatedAt: string };
    };
    assert.equal(newsBody.ok, true);
    assert.equal(newsBody.items.length, 8);
    assert.deepEqual(newsBody.stats, {
      total: 8,
      summarized: 5,
      pending: 1,
      processing: 1,
      failed: 1,
    });
    assert.equal(newsBody.status.deliveryDisabled, false);
    assert.ok(newsBody.status.lastUpdatedAt.length > 0);

    const rich = newsBody.items.find((i) => i.id === 'n_rich');
    assert.ok(rich, 'Expected n_rich item in list');
    assert.equal(rich.title, '富文本新闻');
    assert.equal(rich.overview, '富文本概述');
    assert.equal(rich.analysis, '富文本分析');
    assert.equal(rich.body, '这是完整正文内容');
    assert.deepEqual(rich.tags, ['AI', '存储']);
    assert.equal(rich.valueScore, 88);
    assert.equal(rich.imageUrl, `/api/news/image/${encodeURIComponent('cover.png')}`);
    assert.equal(rich.later, false);
    assert.equal(rich.archived, false);
    assert.equal(rich.notes, '');
    assert.deepEqual(rich.chat, []);
    assert.equal(typeof rich.read, 'boolean');
    assert.equal(typeof rich.favorite, 'boolean');

    const demo = newsBody.items.find((i) => i.id === 'demo_news_1');
    assert.ok(demo);
    assert.equal(demo.title, '国家卫健委发布新一代智慧医院信创与容灾建设指南');
    assert.equal(demo.read, false);
    assert.equal(demo.favorite, false);

    // 2. Detail GET including user state & chat
    const detailBeforeRes = await app.request('http://127.0.0.1/api/news/demo_news_1', {
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(detailBeforeRes.status, 200);
    const detailBefore = (await detailBeforeRes.json()) as {
      item: { id: string; state: Record<string, unknown>; chat: unknown[] };
    };
    assert.equal(detailBefore.item.id, 'demo_news_1');
    assert.deepEqual(detailBefore.item.chat, []);
    assert.equal(detailBefore.item.state.later, false);

    const missingRes = await app.request('http://127.0.0.1/api/news/not-exist', {
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(missingRes.status, 404);

    // 3. State supports read/favorite/later/archived/notes
    const stateRes = await app.request('http://127.0.0.1/api/news/demo_news_1/state', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({
        read: true,
        favorite: true,
        later: true,
        archived: false,
        notes: '值得细读：同城双活要求',
      }),
    });
    assert.equal(stateRes.status, 200);
    const stateBody = (await stateRes.json()) as { state: Record<string, unknown> };
    assert.equal(stateBody.state.read, true);
    assert.equal(stateBody.state.favorite, true);
    assert.equal(stateBody.state.later, true);
    assert.equal(stateBody.state.archived, false);
    assert.equal(stateBody.state.notes, '值得细读：同城双活要求');

    // 4. Archive note creates structured note (category 资讯摘录) and marks archived
    const archiveRes = await app.request('http://127.0.0.1/api/news/demo_news_1/archive-note', {
      method: 'POST',
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(archiveRes.status, 200);
    const archiveBody = (await archiveRes.json()) as {
      ok: boolean;
      note: { id: string; category: string; content: string };
      state: Record<string, unknown>;
    };
    assert.equal(archiveBody.ok, true);
    assert.equal(archiveBody.note.category, '资讯摘录');
    assert.match(archiveBody.note.content, /值得细读：同城双活要求/);
    assert.match(archiveBody.note.content, /国家卫健委发布新一代智慧医院/);
    assert.equal(archiveBody.state.archived, true);
    assert.equal(archiveBody.state.notes, '值得细读：同城双活要求');

    const detailAfterArchive = (await (
      await app.request('http://127.0.0.1/api/news/demo_news_1', {
        headers: bearer(tokSa.plainToken),
      })
    ).json()) as { item: { archived: boolean; later: boolean; notes: string; state: Record<string, unknown> } };
    assert.equal(detailAfterArchive.item.archived, true);
    assert.equal(detailAfterArchive.item.later, true);
    assert.equal(detailAfterArchive.item.notes, '值得细读：同城双活要求');
    assert.equal(detailAfterArchive.item.state.archived, true);

    // 5. Chat offline -> 503 relay_offline
    const chatOffRes = await app.request('http://127.0.0.1/api/news/demo_news_1/chat', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ message: '这篇资讯对医院项目有什么影响？' }),
    });
    assert.equal(chatOffRes.status, 503);
    const chatOffBody = (await chatOffRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(chatOffBody.ok, false);
    assert.equal(chatOffBody.code, 'relay_offline');
    assert.equal(chatOffBody.error, 'AI 助手当前离线，暂无法进行资讯问答。');

    // 6. Chat online appends user + assistant turns and preserves state
    const chatWorker = (async () => {
      const task = await relayBridge.take(3000);
      assert.ok(task, 'Expected relay worker to receive news chat task');
      relayBridge.reply({
        id: task.id,
        session: task.session,
        text: '该指南要求三级医院核心业务逐步具备同城双活或两地三中心容灾能力。',
      });
      return task;
    })();
    const chatOnRes = await app.request('http://127.0.0.1/api/news/demo_news_1/chat', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ message: '这篇资讯对医院项目有什么影响？' }),
    });
    const chatTask = await chatWorker;
    assert.equal(chatOnRes.status, 200);
    const chatOnBody = (await chatOnRes.json()) as {
      ok: boolean;
      reply: string;
      chat: Array<{ role: string; content: string; createdAt: string }>;
    };
    assert.equal(chatOnBody.ok, true);
    assert.match(chatOnBody.reply, /同城双活/);
    assert.equal(chatOnBody.chat.length, 2);
    assert.equal(chatOnBody.chat[0]!.role, 'user');
    assert.equal(chatOnBody.chat[1]!.role, 'assistant');
    assert.ok(chatTask.messages.some((m) => String(m.content).includes('文章资料')));

    const detailAfterChat = (await (
      await app.request('http://127.0.0.1/api/news/demo_news_1', {
        headers: bearer(tokSa.plainToken),
      })
    ).json()) as { item: { chat: Array<{ role: string }>; state: { archived: boolean } } };
    assert.equal(detailAfterChat.item.chat.length, 2);
    assert.equal(detailAfterChat.item.state.archived, true);

    // 7. Refresh respects WB_NEWS_DELIVERY=disabled
    process.env.WB_NEWS_DELIVERY = 'disabled';
    const refreshDisabledRes = await app.request('http://127.0.0.1/api/news/refresh', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
    });
    assert.equal(refreshDisabledRes.status, 200);
    const refreshDisabledBody = (await refreshDisabledRes.json()) as {
      ok: boolean;
      skipped: boolean;
      message: string;
    };
    assert.equal(refreshDisabledBody.ok, true);
    assert.equal(refreshDisabledBody.skipped, true);
    assert.equal(refreshDisabledBody.message, '当前处于隔离模式（已禁用外部新闻拉取），保留现有本地资讯。');
    assert.equal(fetchCount, 0);

    delete process.env.WB_NEWS_DELIVERY;
    const refreshQueuedRes = await app.request('http://127.0.0.1/api/news/refresh', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
    });
    assert.equal(refreshQueuedRes.status, 200);
    const refreshQueuedBody = (await refreshQueuedRes.json()) as {
      ok: boolean;
      queued: boolean;
      status: string;
      skipped: boolean;
      skippedReason?: string;
      ingested: number;
      summarized: number;
      errors: string[];
      message: string;
    };
    assert.equal(refreshQueuedBody.ok, true);
    assert.equal(refreshQueuedBody.queued, true);
    assert.equal(fetchCount, 1);
    assert.equal(refreshQueuedBody.ingested, 1);
    assert.equal(refreshQueuedBody.summarized, 0);
    assert.equal(refreshQueuedBody.status, 'skipped');
    assert.equal(refreshQueuedBody.skipped, true);
    assert.ok(
      refreshQueuedBody.skippedReason === 'relay_offline' ||
        refreshQueuedBody.skippedReason === 'outside_window'
    );
    assert.deepEqual(refreshQueuedBody.errors, []);
    assert.match(refreshQueuedBody.message, /资讯刷新/);
  } finally {
    if (savedDelivery === undefined) delete process.env.WB_NEWS_DELIVERY;
    else process.env.WB_NEWS_DELIVERY = savedDelivery;
    if (savedNewsDir === undefined) delete process.env.NEWS_DIR;
    else process.env.NEWS_DIR = savedNewsDir;
    if (savedBuiltin === undefined) delete process.env.WB_NEWS_BUILTIN_SOURCES;
    else process.env.WB_NEWS_BUILTIN_SOURCES = savedBuiltin;
    relayBridge.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2.5 Parity: AI settings GET overrides/sources/stats & model connectivity test', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'pass-sa-123', role: 'super_admin' });
  const guest = createUser(db, { username: 'guest1', password: 'pass-guest-123', role: 'guest' });
  const tokSa = createUserApiToken(db, { userId: sa.id, name: 'sa-full', scopes: ['full'], allowDirectWrite: true });
  const tokGuest = createUserApiToken(db, { userId: guest.id, name: 'guest-full', scopes: ['full'], allowDirectWrite: true });
  const { app, relayBridge } = createApiApp({ db });
  const envKeys = ['WB_CHAT_MODEL', 'WB_CHAT_REASONING', 'WB_NEWS_MODEL', 'WB_NEWS_REASONING'] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];

  try {
    for (const key of envKeys) delete process.env[key];

    const seedRes = await app.request('http://127.0.0.1/api/onboarding/seed-demo', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
    });
    assert.equal(seedRes.status, 200);

    // Auth required on /api/settings/ai
    const unauthRes = await app.request('http://127.0.0.1/api/settings/ai');
    assert.equal(unauthRes.status, 401);

    const aiRes = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(aiRes.status, 200);
    const aiBody = (await aiRes.json()) as {
      ok: boolean;
      overrides: Record<string, string>;
      effective: Record<string, string>;
      sources: Record<string, string>;
      relayOnline: boolean;
      newsStats: { total: number; summarized: number; pending: number; processing: number; failed: number };
    };
    assert.equal(aiBody.ok, true);
    assert.deepEqual(aiBody.overrides, {
      chatModel: '',
      chatReasoning: '',
      newsModel: '',
      newsReasoning: '',
    });
    assert.equal(aiBody.effective.chatModel, '');
    assert.equal(aiBody.effective.newsModel, '');
    assert.equal(aiBody.effective.newsReasoning, 'low');
    assert.equal(aiBody.sources.chatModel, 'default');
    assert.equal(aiBody.sources.newsModel, 'default');
    assert.equal(aiBody.sources.newsReasoning, 'default');
    assert.equal(aiBody.relayOnline, false);
    assert.deepEqual(aiBody.newsStats, { total: 4, summarized: 4, pending: 0, processing: 0, failed: 0 });

    // Explicit server env configuration resolves both slots from environment
    process.env.WB_CHAT_MODEL = 'env/chat-model';
    process.env.WB_NEWS_MODEL = 'env/news-model';
    process.env.WB_CHAT_REASONING = 'medium';
    const aiEnvRes = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(aiEnvRes.status, 200);
    const aiEnvBody = (await aiEnvRes.json()) as {
      effective: Record<string, string>;
      sources: Record<string, string>;
    };
    assert.equal(aiEnvBody.effective.chatModel, 'env/chat-model');
    assert.equal(aiEnvBody.effective.newsModel, 'env/news-model');
    assert.equal(aiEnvBody.effective.chatReasoning, 'medium');
    assert.equal(aiEnvBody.sources.chatModel, 'server');
    assert.equal(aiEnvBody.sources.newsModel, 'server');
    assert.equal(aiEnvBody.sources.chatReasoning, 'server');
    for (const key of ['WB_CHAT_MODEL', 'WB_NEWS_MODEL', 'WB_CHAT_REASONING']) {
      delete process.env[key];
    }

    // User override block in user_settings ("ai" key)
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'ai', ?, ?)
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json`
    ).run(
      sa.id,
      JSON.stringify({
        chatModel: 'custom/model-a',
        chatReasoning: 'high',
        newsModel: 'custom/news-b',
        newsReasoning: 'none',
      }),
      new Date().toISOString()
    );
    const aiRes2 = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: bearer(tokSa.plainToken),
    });
    const aiBody2 = (await aiRes2.json()) as {
      overrides: Record<string, string>;
      effective: Record<string, string>;
      sources: Record<string, string>;
    };
    assert.deepEqual(aiBody2.overrides, {
      chatModel: 'custom/model-a',
      chatReasoning: 'high',
      newsModel: 'custom/news-b',
      newsReasoning: 'none',
    });
    assert.equal(aiBody2.effective.chatModel, 'custom/model-a');
    assert.equal(aiBody2.effective.chatReasoning, 'high');
    assert.equal(aiBody2.effective.newsModel, 'custom/news-b');
    assert.equal(aiBody2.effective.newsReasoning, 'none');
    assert.equal(aiBody2.sources.chatModel, 'web');
    assert.equal(aiBody2.sources.chatReasoning, 'web');
    assert.equal(aiBody2.sources.newsModel, 'web');
    assert.equal(aiBody2.sources.newsReasoning, 'web');

    // Frontend aiSlots shape is honored and takes precedence over ai key
    db.prepare(
      `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
       VALUES (?, 'aiSlots', ?, ?)
       ON CONFLICT(user_id, setting_key) DO UPDATE SET value_json = excluded.value_json`
    ).run(
      sa.id,
      JSON.stringify({
        chat: { model: 'custom/chat-a', reasoning: 'medium' },
        news: { model: 'custom/news-b', reasoning: 'none' },
      }),
      new Date().toISOString()
    );
    const aiRes3 = await app.request('http://127.0.0.1/api/settings/ai', {
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(aiRes3.status, 200);
    const aiBody3 = (await aiRes3.json()) as {
      overrides: Record<string, string>;
      effective: Record<string, string>;
      sources: Record<string, string>;
      slots: { chat: { model: string; reasoning: string }; news: { model: string; reasoning: string } };
    };
    assert.deepEqual(aiBody3.overrides, {
      chatModel: 'custom/chat-a',
      chatReasoning: 'medium',
      newsModel: 'custom/news-b',
      newsReasoning: 'none',
    });
    assert.equal(aiBody3.effective.chatModel, 'custom/chat-a');
    assert.equal(aiBody3.effective.chatReasoning, 'medium');
    assert.equal(aiBody3.effective.newsModel, 'custom/news-b');
    assert.equal(aiBody3.effective.newsReasoning, 'none');
    assert.equal(aiBody3.sources.chatModel, 'web');
    assert.equal(aiBody3.sources.chatReasoning, 'web');
    assert.equal(aiBody3.sources.newsModel, 'web');
    assert.equal(aiBody3.sources.newsReasoning, 'web');
    assert.deepEqual(aiBody3.slots, {
      chat: { model: 'custom/chat-a', reasoning: 'medium' },
      news: { model: 'custom/news-b', reasoning: 'none' },
    });

    // Offline model connectivity test -> explicit 503
    const testOffRes = await app.request('http://127.0.0.1/api/settings/ai/test', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ slot: 'chat' }),
    });
    assert.equal(testOffRes.status, 503);
    const testOffBody = (await testOffRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(testOffBody.ok, false);
    assert.equal(testOffBody.code, 'relay_offline');
    assert.equal(testOffBody.error, 'AI 通道当前离线，无法完成模型连通性测试。');

    const badSlotRes = await app.request('http://127.0.0.1/api/settings/ai/test', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ slot: 'video' }),
    });
    assert.equal(badSlotRes.status, 400);

    // Guest has ai.chat hard-disabled
    const guestTestRes = await app.request('http://127.0.0.1/api/settings/ai/test', {
      method: 'POST',
      headers: authHeaders(tokGuest.plainToken),
      body: JSON.stringify({ slot: 'chat' }),
    });
    assert.equal(guestTestRes.status, 403);

    // Online connectivity test via relay worker
    const pingWorker = (async () => {
      const task = await relayBridge.take(3000);
      assert.ok(task, 'Expected relay worker to receive settings test ping');
      relayBridge.reply({ id: task.id, session: task.session, text: 'OK' });
      return task;
    })();
    const testOnRes = await app.request('http://127.0.0.1/api/settings/ai/test', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ slot: 'news', model: 'custom/news-b', reasoning: 'low' }),
    });
    const pingTask = await pingWorker;
    assert.equal(testOnRes.status, 200);
    const testOnBody = (await testOnRes.json()) as {
      ok: boolean;
      slot: string;
      latencyMs: number;
      replyPreview: string;
    };
    assert.equal(testOnBody.ok, true);
    assert.equal(testOnBody.slot, 'news');
    assert.equal(typeof testOnBody.latencyMs, 'number');
    assert.ok(testOnBody.latencyMs >= 0);
    assert.equal(testOnBody.replyPreview, 'OK');
    assert.equal(pingTask.wbModel, 'custom/news-b');
    assert.equal(pingTask.wbReasoning, 'low');
    assert.equal(pingTask.capabilityMode, 'restricted');
  } finally {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    relayBridge.close();
    db.close();
  }
});

test('V2.5 Parity: Portability Markdown export + JSON/CSV import preview/apply (skip vs overwrite)', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'pass-sa-123', role: 'super_admin' });
  const member = createUser(db, { username: 'mem', password: 'pass-mem-123', role: 'member' });
  const tokSa = createUserApiToken(db, { userId: sa.id, name: 'sa-full', scopes: ['full'], allowDirectWrite: true });
  const tokMem = createUserApiToken(db, { userId: member.id, name: 'mem-full', scopes: ['full'], allowDirectWrite: true });
  const { app } = createApiApp({ db });

  try {
    await postAction(app, tokSa.plainToken, 'project.create', {
      name: '某三甲医院信创双活存储扩容',
      client: '华东示范医院',
      type: '技术标书撰写',
      stage: '标书编制',
      priority: '高',
      progressSummary: '已完成容量测算',
    });
    await postAction(app, tokSa.plainToken, 'task.create', {
      title: '核对招标文件全部星号条款',
      priority: '高',
      dueDate: '2026-12-28',
    });
    await postAction(app, tokSa.plainToken, 'event.create', {
      title: '信创双活方案技术评审会',
      startDate: '2026-12-26',
      startTime: '14:30',
      endTime: '15:30',
    });
    await postAction(app, tokSa.plainToken, 'note.create', {
      category: '客户沟通',
      content: '客户明确要求 RPO=0、RTO<30s。',
    });

    // 1. Export Markdown
    const exportRes = await app.request('http://127.0.0.1/api/workspace/export-markdown', {
      headers: bearer(tokSa.plainToken),
    });
    assert.equal(exportRes.status, 200);
    const exportBody = (await exportRes.json()) as { ok: boolean; filename: string; markdown: string };
    assert.equal(exportBody.ok, true);
    assert.match(exportBody.filename, /^workbench-export-\d{4}-\d{2}-\d{2}\.md$/);
    assert.match(exportBody.markdown, /## 项目/);
    assert.match(exportBody.markdown, /## 任务/);
    assert.match(exportBody.markdown, /## 日程/);
    assert.match(exportBody.markdown, /## 笔记/);
    assert.match(exportBody.markdown, /某三甲医院信创双活存储扩容/);
    assert.match(exportBody.markdown, /核对招标文件全部星号条款/);
    assert.match(exportBody.markdown, /信创双活方案技术评审会/);
    assert.match(exportBody.markdown, /客户明确要求 RPO=0、RTO<30s。/);

    const importPayload = {
      projects: [
        { name: '某三甲医院信创双活存储扩容', client: '不应覆盖客户' },
        { name: '导入的新项目 Alpha', client: '新客户', stage: '需求调研', priority: '高', dueDate: '2026-12-30' },
        { client: '缺少名称的错误项目' },
      ],
      tasks: [
        { title: '导入的新任务 Beta', projectName: '导入的新项目 Alpha', priority: '高', dueDate: '2026-12-28' },
        { priority: '中' },
      ],
      events: [
        { title: '导入的新会议 Gamma', startDate: '2026-12-26', startTime: '10:00', endTime: '11:00', projectName: '导入的新项目 Alpha' },
      ],
      notes: [
        { content: '导入的新笔记 Delta', category: '客户沟通', projectName: '导入的新项目 Alpha' },
      ],
    };

    // 2. JSON preview: duplicates + errors + previewItems
    const previewRes = await app.request('http://127.0.0.1/api/workspace/import-preview', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'json', rawText: JSON.stringify(importPayload) }),
    });
    assert.equal(previewRes.status, 200);
    const previewBody = (await previewRes.json()) as {
      ok: boolean;
      format: string;
      summary: { projects: number; tasks: number; events: number; notes: number; duplicates: number; errors: number };
      previewItems: Array<{ kind: string; label: string; status: string }>;
    };
    assert.equal(previewBody.ok, true);
    assert.equal(previewBody.format, 'json');
    assert.deepEqual(previewBody.summary, {
      projects: 2,
      tasks: 1,
      events: 1,
      notes: 1,
      duplicates: 1,
      errors: 2,
    });
    assert.equal(previewBody.previewItems.length, 5);
    const dupProject = previewBody.previewItems.find((p) => p.label === '某三甲医院信创双活存储扩容');
    assert.equal(dupProject?.kind, 'project');
    assert.equal(dupProject?.status, 'duplicate');
    const newProject = previewBody.previewItems.find((p) => p.label === '导入的新项目 Alpha');
    assert.equal(newProject?.status, 'new');
    assert.ok(previewBody.previewItems.some((p) => p.kind === 'event' && p.label === '导入的新会议 Gamma' && p.status === 'new'));

    // 3. Apply with strategy=skip: duplicates skipped, new imported
    const applySkipRes = await app.request('http://127.0.0.1/api/workspace/import-apply', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'json', rawText: JSON.stringify(importPayload), strategy: 'skip' }),
    });
    assert.equal(applySkipRes.status, 200);
    const applySkipBody = (await applySkipRes.json()) as {
      ok: boolean;
      imported: { projects: number; tasks: number; events: number; notes: number; updated: number; skipped: number };
    };
    assert.equal(applySkipBody.ok, true);
    assert.deepEqual(applySkipBody.imported, {
      projects: 1,
      tasks: 1,
      events: 1,
      notes: 1,
      updated: 0,
      skipped: 1,
    });

    const projectsRes = await app.request('http://127.0.0.1/api/projects', { headers: bearer(tokSa.plainToken) });
    const projectsBody = (await projectsRes.json()) as {
      projects: Array<{ id: string; name: string; client: string }>;
    };
    const existingProject = projectsBody.projects.find((p) => p.name === '某三甲医院信创双活存储扩容');
    assert.equal(existingProject?.client, '华东示范医院');
    const alphaProject = projectsBody.projects.find((p) => p.name === '导入的新项目 Alpha');
    assert.ok(alphaProject);
    assert.equal(alphaProject?.client, '新客户');

    const tasksRes = await app.request('http://127.0.0.1/api/tasks', { headers: bearer(tokSa.plainToken) });
    const tasksBody = (await tasksRes.json()) as {
      tasks: Array<{ id: string; title: string; project_id: string | null; priority: string; note: string }>;
    };
    const betaTask = tasksBody.tasks.find((t) => t.title === '导入的新任务 Beta');
    assert.ok(betaTask);
    assert.equal(betaTask?.project_id, alphaProject?.id);

    // Re-preview after import: all 5 valid items are duplicates now
    const previewAfterRes = await app.request('http://127.0.0.1/api/workspace/import-preview', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'json', rawText: JSON.stringify(importPayload) }),
    });
    const previewAfterBody = (await previewAfterRes.json()) as {
      summary: { duplicates: number; errors: number };
    };
    assert.equal(previewAfterBody.summary.duplicates, 5);
    assert.equal(previewAfterBody.summary.errors, 2);

    // 4. Apply with strategy=overwrite: existing owned rows updated
    const overwritePayload = {
      projects: [
        {
          name: '某三甲医院信创双活存储扩容',
          client: '覆盖后的客户',
          progressSummary: '覆盖后的进展',
        },
      ],
      tasks: [
        {
          title: '导入的新任务 Beta',
          projectName: '导入的新项目 Alpha',
          priority: '低',
          note: '已覆盖任务备注',
        },
      ],
    };
    const applyOverwriteRes = await app.request('http://127.0.0.1/api/workspace/import-apply', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({
        format: 'json',
        rawText: JSON.stringify(overwritePayload),
        strategy: 'overwrite',
      }),
    });
    assert.equal(applyOverwriteRes.status, 200);
    const applyOverwriteBody = (await applyOverwriteRes.json()) as {
      ok: boolean;
      imported: { projects: number; tasks: number; events: number; notes: number; updated: number; skipped: number };
    };
    assert.equal(applyOverwriteBody.ok, true);
    assert.deepEqual(applyOverwriteBody.imported, {
      projects: 0,
      tasks: 0,
      events: 0,
      notes: 0,
      updated: 2,
      skipped: 0,
    });

    const projectsAfter = (await (
      await app.request('http://127.0.0.1/api/projects', { headers: bearer(tokSa.plainToken) })
    ).json()) as { projects: Array<{ name: string; client: string; progress_summary: string }> };
    const overwrittenProject = projectsAfter.projects.find((p) => p.name === '某三甲医院信创双活存储扩容');
    assert.equal(overwrittenProject?.client, '覆盖后的客户');
    assert.equal(overwrittenProject?.progress_summary, '覆盖后的进展');

    const tasksAfter = (await (
      await app.request('http://127.0.0.1/api/tasks', { headers: bearer(tokSa.plainToken) })
    ).json()) as { tasks: Array<{ title: string; priority: string; note: string }> };
    const overwrittenTask = tasksAfter.tasks.find((t) => t.title === '导入的新任务 Beta');
    assert.equal(overwrittenTask?.priority, '低');
    assert.equal(overwrittenTask?.note, '已覆盖任务备注');

    // 5. CSV import with UTF-8 BOM, quoted comma + multiline field
    const taskCsv =
      '\uFEFF标题,优先级,截止日期,备注\r\n"整理 POC 报告, 补充图表",高,2026-12-28,"第一行\n第二行"\r\n';
    const csvPreviewRes = await app.request('http://127.0.0.1/api/workspace/import-preview', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'csv', csvKind: 'tasks', rawText: taskCsv }),
    });
    assert.equal(csvPreviewRes.status, 200);
    const csvPreviewBody = (await csvPreviewRes.json()) as {
      ok: boolean;
      format: string;
      summary: { projects: number; tasks: number; events: number; notes: number; duplicates: number; errors: number };
      previewItems: Array<{ kind: string; label: string; status: string }>;
    };
    assert.equal(csvPreviewBody.ok, true);
    assert.equal(csvPreviewBody.format, 'csv');
    assert.deepEqual(csvPreviewBody.summary, {
      projects: 0,
      tasks: 1,
      events: 0,
      notes: 0,
      duplicates: 0,
      errors: 0,
    });
    assert.equal(csvPreviewBody.previewItems[0]?.label, '整理 POC 报告, 补充图表');
    assert.equal(csvPreviewBody.previewItems[0]?.kind, 'task');

    const csvApplyRes = await app.request('http://127.0.0.1/api/workspace/import-apply', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'csv', csvKind: 'tasks', rawText: taskCsv, strategy: 'skip' }),
    });
    assert.equal(csvApplyRes.status, 200);
    const csvApplyBody = (await csvApplyRes.json()) as {
      imported: { projects: number; tasks: number; events: number; notes: number; updated: number; skipped: number };
    };
    assert.deepEqual(csvApplyBody.imported, {
      projects: 0,
      tasks: 1,
      events: 0,
      notes: 0,
      updated: 0,
      skipped: 0,
    });
    const tasksAfterCsv = (await (
      await app.request('http://127.0.0.1/api/tasks', { headers: bearer(tokSa.plainToken) })
    ).json()) as { tasks: Array<{ title: string; priority: string; due_date: string; note: string }> };
    const csvTask = tasksAfterCsv.tasks.find((t) => t.title === '整理 POC 报告, 补充图表');
    assert.ok(csvTask);
    assert.equal(csvTask?.priority, '高');
    assert.equal(csvTask?.due_date, '2026-12-28');
    assert.equal(csvTask?.note, '第一行\n第二行');

    const projectCsv = '名称,客户,阶段,优先级,截止日期\nCSV新项目,测试客户,方案编制,高,2026-12-31\n';
    const projPreviewRes = await app.request('http://127.0.0.1/api/workspace/import-preview', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'csv', csvKind: 'projects', rawText: projectCsv }),
    });
    const projPreviewBody = (await projPreviewRes.json()) as {
      summary: { projects: number; errors: number; duplicates: number };
    };
    assert.equal(projPreviewBody.summary.projects, 1);
    assert.equal(projPreviewBody.summary.errors, 0);
    assert.equal(projPreviewBody.summary.duplicates, 0);

    const projApplyRes = await app.request('http://127.0.0.1/api/workspace/import-apply', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'csv', csvKind: 'projects', rawText: projectCsv, strategy: 'skip' }),
    });
    assert.equal(projApplyRes.status, 200);
    const projApplyBody = (await projApplyRes.json()) as {
      imported: { projects: number; tasks: number; errors?: number };
    };
    assert.equal(projApplyBody.imported.projects, 1);
    const projectsAfterCsv = (await (
      await app.request('http://127.0.0.1/api/projects', { headers: bearer(tokSa.plainToken) })
    ).json()) as { projects: Array<{ name: string; client: string; stage: string; priority: string; due_date: string }> };
    const csvProject = projectsAfterCsv.projects.find((p) => p.name === 'CSV新项目');
    assert.equal(csvProject?.client, '测试客户');
    assert.equal(csvProject?.stage, '方案编制');
    assert.equal(csvProject?.priority, '高');
    assert.equal(csvProject?.due_date, '2026-12-31');

    // 5b. Frontend alias fields: type -> csvKind, content -> rawText
    const aliasNoteCsv = '内容,分类\n别名导入笔记 Epsilon,客户沟通\n';
    const aliasPreviewRes = await app.request('http://127.0.0.1/api/workspace/import-preview', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'csv', type: 'notes', content: aliasNoteCsv }),
    });
    assert.equal(aliasPreviewRes.status, 200);
    const aliasPreviewBody = (await aliasPreviewRes.json()) as {
      ok: boolean;
      format: string;
      summary: { projects: number; tasks: number; events: number; notes: number; duplicates: number; errors: number };
      previewItems: Array<{ kind: string; label: string; status: string }>;
    };
    assert.equal(aliasPreviewBody.ok, true);
    assert.equal(aliasPreviewBody.format, 'csv');
    assert.deepEqual(aliasPreviewBody.summary, {
      projects: 0,
      tasks: 0,
      events: 0,
      notes: 1,
      duplicates: 0,
      errors: 0,
    });
    assert.equal(aliasPreviewBody.previewItems[0]?.kind, 'note');
    assert.equal(aliasPreviewBody.previewItems[0]?.label, '别名导入笔记 Epsilon');
    assert.equal(aliasPreviewBody.previewItems[0]?.status, 'new');

    const aliasApplyRes = await app.request('http://127.0.0.1/api/workspace/import-apply', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'csv', type: 'notes', content: aliasNoteCsv, strategy: 'skip' }),
    });
    assert.equal(aliasApplyRes.status, 200);
    const aliasApplyBody = (await aliasApplyRes.json()) as {
      ok: boolean;
      imported: { projects: number; tasks: number; events: number; notes: number; updated: number; skipped: number };
    };
    assert.equal(aliasApplyBody.ok, true);
    assert.deepEqual(aliasApplyBody.imported, {
      projects: 0,
      tasks: 0,
      events: 0,
      notes: 1,
      updated: 0,
      skipped: 0,
    });
    const aliasNotesBody = (await (
      await app.request('http://127.0.0.1/api/notes', { headers: bearer(tokSa.plainToken) })
    ).json()) as { notes: Array<{ content: string }> };
    assert.ok(aliasNotesBody.notes.some((n) => n.content === '别名导入笔记 Epsilon'));

    // 6. Row-level isolation: member importing same project name as SA sees it as new (no cross-user collision)
    const memberPreviewRes = await app.request('http://127.0.0.1/api/workspace/import-preview', {
      method: 'POST',
      headers: authHeaders(tokMem.plainToken),
      body: JSON.stringify({
        format: 'json',
        rawText: JSON.stringify({ projects: [{ name: '某三甲医院信创双活存储扩容' }] }),
      }),
    });
    const memberPreviewBody = (await memberPreviewRes.json()) as {
      summary: { duplicates: number; projects: number };
      previewItems: Array<{ status: string }>;
    };
    assert.equal(memberPreviewBody.summary.duplicates, 0);
    assert.equal(memberPreviewBody.previewItems[0]?.status, 'new');

    // 7. Malformed raw text -> explicit 400
    const badJsonRes = await app.request('http://127.0.0.1/api/workspace/import-preview', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ format: 'json', rawText: '{not-valid-json' }),
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = (await badJsonRes.json()) as { ok: boolean; code: string };
    assert.equal(badJsonBody.ok, false);
    assert.equal(badJsonBody.code, 'validation_error');
  } finally {
    db.close();
  }
});

test('V2.5 Parity: Review generate template + AI polish with strict isolated project exclusion', async () => {
  const db = openDatabase(':memory:', { initSchema: true });
  const sa = createUser(db, { username: 'sa', password: 'pass-sa-123', role: 'super_admin' });
  const member = createUser(db, { username: 'mem', password: 'pass-mem-123', role: 'member' });
  const tokSa = createUserApiToken(db, { userId: sa.id, name: 'sa-full', scopes: ['full'], allowDirectWrite: true });
  const tokMem = createUserApiToken(db, { userId: member.id, name: 'mem-full', scopes: ['full'], allowDirectWrite: true });
  const { app, relayBridge } = createApiApp({ db });

  try {
    const today = new Date().toISOString().slice(0, 10);
    const startYmd = addDaysYmd(today, -3);
    const endYmd = addDaysYmd(today, 3);

    // Normal visible project + task/event/note
    const normalProjRes = await postAction(app, tokSa.plainToken, 'project.create', {
      name: '复盘可见项目',
      client: '复盘客户',
      stage: '方案编制',
      priority: '高',
      risk: '高',
      progressSummary: '复盘可见进展摘要',
      nextStep: '复盘可见下一步',
    });
    const normalPid = ((normalProjRes.data as { project: { id: string } }).project).id;
    await postAction(app, tokSa.plainToken, 'task.create', {
      projectId: normalPid,
      title: '复盘可见已完成任务',
      status: 'done',
      priority: '高',
      dueDate: today,
    });
    await postAction(app, tokSa.plainToken, 'task.create', {
      projectId: normalPid,
      title: '复盘可见等待任务',
      status: 'waiting',
      waitingFor: '客户确认',
      priority: '中',
      dueDate: today,
    });
    await postAction(app, tokSa.plainToken, 'task.create', {
      projectId: null,
      title: '独立复盘任务',
      priority: '高',
      dueDate: today,
    });
    await postAction(app, tokSa.plainToken, 'event.create', {
      projectId: normalPid,
      title: '复盘可见会议',
      startDate: today,
      startTime: '10:00',
      endTime: '11:00',
    });
    await postAction(app, tokSa.plainToken, 'note.create', {
      projectId: normalPid,
      category: '客户沟通',
      content: '复盘可见笔记内容',
    });

    // Isolated project + task/event/note (must NEVER appear in review markdown)
    const isoProjRes = await postAction(app, tokSa.plainToken, 'project.create', {
      name: '绝密隔离复盘项目',
      aiScopePolicy: 'isolated',
      progressSummary: '绝密隔离进展摘要',
      nextStep: '绝密隔离下一步',
    });
    const isoPid = ((isoProjRes.data as { project: { id: string } }).project).id;
    await postAction(app, tokSa.plainToken, 'task.create', {
      projectId: isoPid,
      title: '绝密隔离复盘任务',
      status: 'done',
      dueDate: today,
    });
    await postAction(app, tokSa.plainToken, 'event.create', {
      projectId: isoPid,
      title: '绝密隔离复盘会议',
      startDate: today,
    });
    await postAction(app, tokSa.plainToken, 'note.create', {
      projectId: isoPid,
      category: '其他',
      content: '绝密隔离复盘笔记',
    });

    // 1. Offline -> honest template draft, includes visible data, excludes isolated data
    const reviewRes = await app.request('http://127.0.0.1/api/workspace/review-generate', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ mode: 'weekly', startYmd, endYmd }),
    });
    assert.equal(reviewRes.status, 200);
    const reviewBody = (await reviewRes.json()) as {
      ok: boolean;
      source: string;
      relayOnline: boolean;
      markdown: string;
    };
    assert.equal(reviewBody.ok, true);
    assert.equal(reviewBody.source, 'template');
    assert.equal(reviewBody.relayOnline, false);
    assert.match(reviewBody.markdown, /周度复盘/);
    assert.match(reviewBody.markdown, /总体概览/);
    assert.match(reviewBody.markdown, /复盘可见项目/);
    assert.match(reviewBody.markdown, /复盘可见进展摘要/);
    assert.match(reviewBody.markdown, /复盘可见已完成任务/);
    assert.match(reviewBody.markdown, /复盘可见等待任务/);
    assert.match(reviewBody.markdown, /独立复盘任务/);
    assert.match(reviewBody.markdown, /复盘可见会议/);
    assert.match(reviewBody.markdown, /复盘可见笔记内容/);
    assert.match(reviewBody.markdown, /下阶段计划/);

    for (const secret of [
      '绝密隔离复盘项目',
      '绝密隔离进展摘要',
      '绝密隔离下一步',
      '绝密隔离复盘任务',
      '绝密隔离复盘会议',
      '绝密隔离复盘笔记',
    ]) {
      assert.ok(
        !reviewBody.markdown.includes(secret),
        `Isolated content leaked into review markdown: ${secret}`
      );
    }

    // 2. Member review generation cannot see SA's projects (row-level isolation, offline template)
    const memberReviewRes = await app.request('http://127.0.0.1/api/workspace/review-generate', {
      method: 'POST',
      headers: authHeaders(tokMem.plainToken),
      body: JSON.stringify({ mode: 'weekly', startYmd, endYmd }),
    });
    assert.equal(memberReviewRes.status, 200);
    const memberReviewBody = (await memberReviewRes.json()) as {
      source: string;
      relayOnline: boolean;
      markdown: string;
    };
    assert.equal(memberReviewBody.source, 'template');
    assert.equal(memberReviewBody.relayOnline, false);
    assert.ok(!memberReviewBody.markdown.includes('复盘可见项目'));
    assert.ok(!memberReviewBody.markdown.includes('绝密隔离复盘项目'));

    // 3. Online AI polish: only non-isolated template is sent to relay
    const polishWorker = (async () => {
      const task = await relayBridge.take(3000);
      assert.ok(task, 'Expected relay worker to receive review polish task');
      relayBridge.reply({
        id: task.id,
        session: task.session,
        text: '# AI 周度复盘\n已基于本地统计草稿完成润色。',
      });
      return task;
    })();
    const aiReviewRes = await app.request('http://127.0.0.1/api/workspace/review-generate', {
      method: 'POST',
      headers: authHeaders(tokSa.plainToken),
      body: JSON.stringify({ mode: 'weekly', startYmd, endYmd }),
    });
    const polishTask = await polishWorker;
    assert.equal(aiReviewRes.status, 200);
    const aiReviewBody = (await aiReviewRes.json()) as {
      ok: boolean;
      source: string;
      relayOnline: boolean;
      markdown: string;
    };
    assert.equal(aiReviewBody.ok, true);
    assert.equal(aiReviewBody.source, 'ai');
    assert.equal(aiReviewBody.relayOnline, true);
    assert.equal(aiReviewBody.markdown, '# AI 周度复盘\n已基于本地统计草稿完成润色。');

    const sentContent = polishTask.messages.map((m) => String(m.content)).join('\n');
    assert.ok(sentContent.includes('复盘可见项目'));
    assert.ok(!sentContent.includes('绝密隔离复盘项目'));
    assert.ok(!sentContent.includes('绝密隔离复盘任务'));
    assert.ok(!sentContent.includes('绝密隔离复盘笔记'));
    assert.ok(!sentContent.includes('绝密隔离复盘会议'));
  } finally {
    relayBridge.close();
    db.close();
  }
});
