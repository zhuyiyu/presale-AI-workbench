import test from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '@workbench/shared';
import { createApiApp } from '../src/app.js';
import { RelayBridge, type RelayAskOptions } from '../src/ai/relay-bridge.js';
import { resolveQuoteGuard } from '../src/ai/quote-source.js';
import { createSession, createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { ingestNewsBatch } from '../src/jobs/news-cache.js';
import { runNewsQueueTick } from '../src/jobs/scheduler.js';

const NOW = new Date('2026-12-29T10:30:00+08:00');
const auth = (token: string) => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });
const json = async <T = Record<string, unknown>>(res: Response): Promise<T> => (await res.json()) as T;

function fixture() {
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'auto-owner', password: 'wb040-test-pass', role: 'super_admin' });
  const ownerToken = createUserApiToken(db, { userId: owner.id, name: 'owner', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const reader = createUser(db, { username: 'auto-reader', password: 'wb040-test-pass', role: 'member' });
  const readerToken = createUserApiToken(db, { userId: reader.id, name: 'reader', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const noNews = createUser(db, { username: 'auto-nonews', password: 'wb040-test-pass', role: 'member', moduleFlags: { calendar: true, news: false, learning: true, apps: true } });
  const noNewsToken = createUserApiToken(db, { userId: noNews.id, name: 'nonews', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const bridge = new RelayBridge();
  let online = true;
  let reply: (opts: RelayAskOptions, index: number) => string = () => '中文概述';
  const calls: RelayAskOptions[] = [];
  bridge.isOnline = () => online;
  bridge.ask = async (opts: RelayAskOptions) => {
    calls.push(opts);
    return reply(opts, calls.length - 1);
  };
  const api = createApiApp({ db, relayBridge: bridge });
  return {
    db, api, bridge, owner, ownerToken, readerToken, noNewsToken, calls,
    setOnline: (v: boolean) => { online = v; },
    setReply: (fn: (opts: RelayAskOptions, index: number) => string) => { reply = fn; },
    async close() { await api.relayBridge.close(); db.close(); },
  };
}

function seed(db: ReturnType<typeof fixture>['db']): void {
  ingestNewsBatch(db, [
    { id: 'en_news', title: 'AI Infrastructure Benchmark Report 2026', summary: 'English summary text.', body: 'English body paragraph discussing inference optimization and batching.', source: 'Source', category: '科技与职业', url: 'https://example.org/en' },
    { id: 'zh_news', title: '中文新闻标题', summary: '中文摘要', body: '中文正文段落。', source: '源', category: '科技与职业', url: 'https://example.org/zh' },
    { id: 'en_done', title: 'Translated English Story', titleZh: '已有中文标题', summary: 'English summary', body: 'English body', source: 'Source', category: '科技与职业', url: 'https://example.org/done' },
  ], { now: NOW.toISOString() });
}

async function saveSetting(app: ReturnType<typeof fixture>['api']['app'], token: string, value: boolean): Promise<void> {
  const res = await app.request('http://127.0.0.1/api/actions/user.settings.update', {
    method: 'POST',
    headers: auth(token),
    body: JSON.stringify({ via: 'web', payload: { key: 'newsAutoTranslateEn', value } }),
  });
  assert.equal(res.status, 200);
}

test('wb040-news translate S1: setting persists via existing settings endpoints and defaults off with zero translation work', async () => {
  const fx = fixture();
  try {
    seed(fx.db);
    const getSettings = async () => (await json<{ settings: Record<string, unknown> }>(await fx.api.app.request('http://127.0.0.1/api/settings', { headers: auth(fx.ownerToken) }))).settings;
    assert.equal((await getSettings()).newsAutoTranslateEn ?? false, false);
    await saveSetting(fx.api.app, fx.ownerToken, true);
    assert.equal((await getSettings()).newsAutoTranslateEn, true);
    await saveSetting(fx.api.app, fx.ownerToken, false);
    assert.equal((await getSettings()).newsAutoTranslateEn, false);

    const tick = await runNewsQueueTick({ db: fx.db, relayBridge: fx.bridge, now: NOW, env: { WB_NEWS_BUILTIN_SOURCES: '0' } });
    assert.equal(tick.summarized, 3);
    assert.equal(fx.calls.length, 3, '开关关闭只走原有概述调用');
    for (const call of fx.calls) {
      const text = call.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      assert.equal(text.includes('titleZh'), false, '开关关闭不得请求标题翻译');
    }
    const detail = await json<{ item: { titleZh?: string; summary: string } }>(await fx.api.app.request('http://127.0.0.1/api/news/en_news', { headers: auth(fx.ownerToken) }));
    assert.equal(detail.item.titleZh ?? '', '');
    assert.match(detail.item.summary, /中文概述/);
  } finally { await fx.close(); }
});

test('wb040-news translate S2: enabled scheduler requests titleZh + overview for untranslated English only and writes record', async () => {
  const fx = fixture();
  try {
    seed(fx.db);
    await saveSetting(fx.api.app, fx.ownerToken, true);
    fx.setReply((opts) => {
      const id = (JSON.parse(String(opts.messages[1]?.content ?? '{}')) as { id?: string }).id;
      if (id === 'en_news') return JSON.stringify({ titleZh: 'AI 基础设施基准报告 2026', overview: '中文概述第一句。中文概述第二句。' });
      return id === 'zh_news' ? '中文新闻概述' : '已有译题的正常概述';
    });
    const tick = await runNewsQueueTick({ db: fx.db, relayBridge: fx.bridge, now: NOW, env: { WB_NEWS_BUILTIN_SOURCES: '0' } });
    assert.equal(tick.summarized, 3);
    assert.equal(fx.calls.length, 3);
    const promptOf = (id: string) => {
      const call = fx.calls.find((c) => (JSON.parse(String(c.messages[1]?.content ?? '{}')) as { id?: string }).id === id);
      assert.ok(call);
      return call.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    };
    const enPrompt = promptOf('en_news');
    assert.match(enPrompt, /titleZh/);
    assert.match(enPrompt, /overview/);
    assert.match(enPrompt, /不可信/);
    assert.equal(promptOf('zh_news').includes('titleZh'), false);
    assert.equal(promptOf('en_done').includes('titleZh'), false, '已有 titleZh 不重复翻译');

    const detail = await json<{ item: { titleZh?: string; overview: string; summary: string } }>(await fx.api.app.request('http://127.0.0.1/api/news/en_news', { headers: auth(fx.ownerToken) }));
    assert.equal(detail.item.titleZh, 'AI 基础设施基准报告 2026');
    assert.match(detail.item.overview, /中文概述第一句/);
    assert.match(detail.item.summary, /中文概述第一句/);
    const done = await json<{ item: { titleZh?: string } }>(await fx.api.app.request('http://127.0.0.1/api/news/en_done', { headers: auth(fx.ownerToken) }));
    assert.equal(done.item.titleZh, '已有中文标题');
    const raw = JSON.parse((fx.db.prepare('SELECT data_json FROM news_items WHERE id = ?').get('en_news') as { data_json: string }).data_json) as Record<string, unknown>;
    assert.equal(raw.titleZh, 'AI 基础设施基准报告 2026');

    const again = await runNewsQueueTick({ db: fx.db, relayBridge: fx.bridge, now: NOW, env: { WB_NEWS_BUILTIN_SOURCES: '0' } });
    assert.equal(again.summarized, 0);
    assert.equal(fx.calls.length, 3, '已有 titleZh/概述后不重复调用');
  } finally { await fx.close(); }
});

test('wb040-news translate S3: POST /api/news/:id/translate auth, offline, CSRF, cache idempotency, version quote linkage', async () => {
  const fx = fixture();
  try {
    seed(fx.db);
    const url = 'http://127.0.0.1/api/news/en_news/translate';
    const getDetail = async () => (await json<{ item: { version: number; translation: string; titleZh?: string } }>(await fx.api.app.request('http://127.0.0.1/api/news/en_news', { headers: auth(fx.ownerToken) }))).item;
    assert.equal((await fx.api.app.request(url, { method: 'POST' })).status, 401);
    assert.equal((await fx.api.app.request(url, { method: 'POST', headers: auth(fx.noNewsToken), body: '{}' })).status, 403);

    fx.setOnline(false);
    const offlineRes = await fx.api.app.request(url, { method: 'POST', headers: auth(fx.ownerToken), body: '{}' });
    assert.equal(offlineRes.status, 503);
    const offline = await json<{ ok: boolean; code: string; error: string }>(offlineRes);
    assert.deepEqual([offline.ok, offline.code], [false, 'relay_offline']);
    assert.match(offline.error, /离线/);
    assert.equal(fx.calls.length, 0);
    assert.equal((await getDetail()).translation, '');

    fx.setOnline(true);
    fx.setReply(() => JSON.stringify({ titleZh: 'AI 基础设施基准报告 2026', translation: '这是自然简体中文译文正文。' }));
    const session = createSession(fx.db, fx.owner.id);
    const cookie = `wb_session=${session.sessionId}`;
    const noCsrf = await fx.api.app.request(url, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' });
    assert.equal(noCsrf.status, 403);
    assert.equal(fx.calls.length, 0);

    const before = (await getDetail()).version;
    const okRes = await fx.api.app.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': session.csrfToken },
      body: '{}',
    });
    assert.equal(okRes.status, 200);
    const ok = await json<{ ok: boolean; cached: boolean; translation: string; titleZh: string; version: number }>(okRes);
    assert.deepEqual([ok.ok, ok.cached, ok.translation, ok.titleZh], [true, false, '这是自然简体中文译文正文。', 'AI 基础设施基准报告 2026']);
    assert.ok(Number.isInteger(ok.version) && ok.version >= 1 && ok.version !== before);
    assert.equal(fx.calls.length, 1);
    const detail = await getDetail();
    assert.deepEqual([detail.translation, detail.titleZh, detail.version], [ok.translation, ok.titleZh, ok.version]);
    const promptText = fx.calls[0]!.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    assert.match(promptText, /不可信/);
    assert.match(promptText, /English body paragraph/);

    const actor = { ...fx.owner, userId: fx.owner.id, authType: 'session' as const, allowDirectWrite: false } as unknown as Actor;
    const quote = { entityType: 'news', entityId: 'en_news', projectId: null, field: 'translation', version: ok.version };
    assert.equal(resolveQuoteGuard(fx.db, actor, { selectedQuote: '自然简体中文译文', selectedQuoteSource: quote }).action, 'allow');
    assert.equal(resolveQuoteGuard(fx.db, actor, { selectedQuote: '自然简体中文译文', selectedQuoteSource: { ...quote, version: before } }).action, 'neutral');

    const cachedRes = await fx.api.app.request(url, { method: 'POST', headers: auth(fx.readerToken), body: '{}' });
    assert.equal(cachedRes.status, 200);
    const cached = await json<{ ok: boolean; cached: boolean; translation: string; titleZh: string; version: number }>(cachedRes);
    assert.deepEqual([cached.ok, cached.cached, cached.translation, cached.titleZh, cached.version], [true, true, ok.translation, ok.titleZh, ok.version]);
    assert.equal(fx.calls.length, 1, '重复翻译命中缓存零模型调用');
  } finally { await fx.close(); }
});

test('wb040-news translate S4: concurrent double-click single-flight calls model once, shares latest version, releases after failure', async () => {
  const fx = fixture();
  try {
    seed(fx.db);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let modelCalls = 0;
    fx.bridge.ask = async (opts) => {
      modelCalls += 1;
      fx.calls.push(opts);
      await gate;
      return JSON.stringify({ titleZh: '并发中文标题', translation: '并发中文译文正文。' });
    };
    const post = (id: string) => fx.api.app.request(`http://127.0.0.1/api/news/${id}/translate`, {
      method: 'POST', headers: auth(fx.ownerToken), body: '{}',
    });
    const firstP = post('en_news');
    const secondP = post('en_news');
    const deadline = Date.now() + 2_000;
    while (modelCalls === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(modelCalls, 1, '首轮并发仅应触发一次上游调用');
    release();
    const [firstRes, secondRes] = await Promise.all([firstP, secondP]);
    assert.equal(firstRes.status, 200);
    assert.equal(secondRes.status, 200);
    type TranslateBody = { ok: boolean; cached: boolean; translation: string; titleZh: string; version: number };
    const first = await json<TranslateBody>(firstRes);
    const second = await json<TranslateBody>(secondRes);
    assert.equal(modelCalls, 1, '并发双击仅调用一次模型');
    assert.equal(first.translation, '并发中文译文正文。');
    assert.deepEqual(
      [second.translation, second.titleZh, second.version],
      [first.translation, first.titleZh, first.version]
    );
    assert.deepEqual([first.cached, second.cached].sort(), [false, true]);

    let attempts = 0;
    let failRelease!: () => void;
    const failGate = new Promise<void>((resolve) => { failRelease = resolve; });
    fx.bridge.ask = async (opts) => {
      attempts += 1;
      fx.calls.push(opts);
      await failGate;
      if (attempts === 1) throw new Error('transient translate failure');
      return JSON.stringify({ translation: '失败后重试译文。' });
    };
    const failP1 = post('en_done');
    const failP2 = post('en_done');
    const failDeadline = Date.now() + 2_000;
    while (attempts === 0 && Date.now() < failDeadline) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(attempts, 1);
    failRelease();
    const failed = await Promise.all([failP1, failP2]);
    assert.deepEqual(failed.map((res) => res.status), [502, 502]);
    assert.equal(attempts, 1, '失败并发仍仅调用一次模型');
    const retryRes = await post('en_done');
    assert.equal(retryRes.status, 200);
    const retry = await json<{ translation: string }>(retryRes);
    assert.equal(retry.translation, '失败后重试译文。');
    assert.equal(attempts, 2, '失败释放占位后可正常重试');
  } finally { await fx.close(); }
});
