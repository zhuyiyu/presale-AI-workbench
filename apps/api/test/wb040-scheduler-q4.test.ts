import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiApp, type CreateApiAppOptions } from '../src/app.js';
import type { RelayAskOptions, RelayBridge } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import {
  createBackgroundScheduler,
  runDailyLearningTick,
  runNewsQueueTick,
} from '../src/jobs/scheduler.js';
import type { NewsFetchFn } from '../src/jobs/news-sources.js';

// WB-040 Q4 unified background scheduling. Offline synthetic fixtures only.
const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const NOW_AI = new Date('2026-12-28T10:05:00+08:00');
const hdr = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const ENV_KEYS = ['NEWS_DIR', 'WB_NEWS_DELIVERY', 'WB_STANDALONE_DESKTOP', 'WB_NEWS_BUILTIN_SOURCES', 'WB_NEWS_CACHE_DIR', 'WB_SYNC_FILE'] as const;

function isolateEnv(t: test.TestContext): void {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

function mockRelay(options: {
  online?: boolean;
  ask?: (opts: RelayAskOptions, index: number) => string | Promise<string>;
} = {}): { bridge: RelayBridge; calls: RelayAskOptions[] } {
  const calls: RelayAskOptions[] = [];
  const bridge = {
    isOnline: () => options.online ?? true,
    ask: async (opts: RelayAskOptions) => {
      const index = calls.length;
      calls.push(opts);
      if (options.ask) return await options.ask(opts, index);
      return '合成摘要';
    },
    getCatalog: () => ({ defaultModel: 'mock/model', models: [{ id: 'mock/model', label: 'Mock' }], updatedAt: '', agent: null }),
    getConnectedAgent: () => null,
    take: async () => null,
    reply: () => ({ ok: true as const }),
    updateCatalog: () => ({ defaultModel: 'mock/model', models: [], updatedAt: '', agent: null }),
    close: () => {},
  };
  return { bridge: bridge as unknown as RelayBridge, calls };
}

function question(n: number): Record<string, unknown> {
  return { question: `问题${n}`, options: ['甲选项', '乙选项', '丙选项'], answerIndex: 1, explanation: `解析${n}` };
}

function strictCard(index: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    title: `严格卡片-${index}`,
    summary: `摘要-${index}`,
    body: `正文-${index}`,
    source: '本地测试源',
    quiz: [question(1), question(2), question(3)],
    ...extra,
  });
}

const rssWith = (title: string, link: string): string =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>源</title><item><title>${title}</title><link>${link}</link><pubDate>Sat, 19 Dec 2026 05:53:10 GMT</pubDate><description><![CDATA[<p>正文 ${title}</p>]]></description></item></channel></rss>`;

function newsFixture(prefix: string) {
  const tmp = mkdtempSync(join(tmpdir(), `wb040-q4-${prefix}-`));
  const cacheDir = join(tmp, 'cache');
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    join(cacheDir, 'news-sources.json'),
    JSON.stringify({ defaults: false, sources: [{ name: '离线源', url: 'https://offline.example/rss', category: '科技与职业' }] })
  );
  return { tmp, cacheDir };
}

function appWithNews(options: CreateApiAppOptions & { newsFetchFn?: NewsFetchFn; newsCacheDir?: string }) {
  return createApiApp(options as CreateApiAppOptions);
}

test('Q4 news: built-in collect -> ingest -> read/favorite/archive, then assistant only summarizes preserving state', async (t) => {
  isolateEnv(t);
  const { tmp, cacheDir } = newsFixture('news');
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'q4-news', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const token = createUserApiToken(db, { userId: owner.id, name: 'q4-news', scopes: ['full'], allowDirectWrite: true }).plainToken;
  let fetchCount = 0;
  const fetchFn: NewsFetchFn = async (url) => {
    fetchCount += 1;
    if (url !== 'https://offline.example/rss') throw new Error(`unexpected ${url}`);
    return new Response(rssWith('离线采集新闻', 'https://offline.example/news/1'), { status: 200 });
  };
  const offline = mockRelay({ online: false });
  const app = appWithNews({ db, relayBridge: offline.bridge, newsFetchFn: fetchFn, newsCacheDir: cacheDir });
  try {
    const refresh = await app.app.request('http://127.0.0.1/api/news/refresh', { method: 'POST', headers: hdr(token), body: '{}' });
    assert.equal(refresh.status, 200);
    const body = (await refresh.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.queued, true);
    assert.equal(body.ingested, 1);
    assert.ok(Array.isArray(body.errors));
    assert.ok(['completed', 'skipped', 'deduped'].includes(String(body.status)));
    assert.equal(fetchCount, 1);
    assert.equal(offline.calls.length, 0);

    const list = (await (await app.app.request('http://127.0.0.1/api/news', { headers: hdr(token) })).json()) as {
      items: Array<{ id: string; title: string; favorite: boolean; read: boolean; archived: boolean }>;
    };
    const item = list.items.find((entry) => entry.title === '离线采集新闻');
    assert.ok(item);
    const stateRes = await app.app.request(`http://127.0.0.1/api/news/${item.id}/state`, {
      method: 'POST', headers: hdr(token), body: JSON.stringify({ read: true, favorite: true, notes: '保留批注' }),
    });
    assert.equal(stateRes.status, 200);
    const archiveRes = await app.app.request(`http://127.0.0.1/api/news/${item.id}/archive-note`, {
      method: 'POST', headers: hdr(token), body: '{}',
    });
    assert.equal(archiveRes.status, 200);
    assert.equal(((await archiveRes.json()) as { state: { archived: boolean } }).state.archived, true);

    const online = mockRelay({ ask: () => '助手补的摘要' });
    const tick = await runNewsQueueTick({ db, relayBridge: online.bridge, now: NOW_AI, env: {}, fetchFn, cacheDir });
    assert.equal(tick.summarized, 1);
    assert.equal(online.calls.length, 1);
    const detail = (await (await app.app.request(`http://127.0.0.1/api/news/${item.id}`, { headers: hdr(token) })).json()) as {
      item: { summary: string; favorite: boolean; read: boolean; archived: boolean; notes: string };
    };
    assert.match(detail.item.summary, /助手补的摘要/);
    assert.deepEqual([detail.item.favorite, detail.item.read, detail.item.archived, detail.item.notes], [true, true, true, '保留批注']);
  } finally {
    db.close();
    await offline.bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q4 news: concurrent manual refresh and scheduler tick execute one fetch, release lock after failure', async (t) => {
  isolateEnv(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW_AI.getTime() });
  const { tmp, cacheDir } = newsFixture('news-concurrent');
  const db = openDatabase(':memory:', { initSchema: true });
  createUser(db, { username: 'q4-news-c', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const token = createUserApiToken(db, { userId: (db.prepare('SELECT id FROM users LIMIT 1').get() as { id: string }).id, name: 'q4-news-c', scopes: ['full'], allowDirectWrite: true }).plainToken;
  let fetchCount = 0;
  let releaseFetch!: () => void;
  let startedResolve!: () => void;
  const started = new Promise<void>((res) => { startedResolve = res; });
  const gate = new Promise<void>((res) => { releaseFetch = res; });
  const fetchFn: NewsFetchFn = async () => {
    fetchCount += 1;
    startedResolve();
    await gate;
    return new Response(rssWith('并发新闻', 'https://offline.example/news/c1'), { status: 200 });
  };
  const relay = mockRelay({ ask: () => '并发摘要' });
  const app = appWithNews({ db, relayBridge: relay.bridge, newsFetchFn: fetchFn, newsCacheDir: cacheDir });
  const scheduler = createBackgroundScheduler({
    db, actionEngine: app.actionEngine, sseHub: app.sseHub, relayBridge: relay.bridge,
    env: { WB_DISABLE_PATROL: '1' }, newsFetchFn: fetchFn, newsCacheDir: cacheDir,
  } as Parameters<typeof createBackgroundScheduler>[0]);
  try {
    const routePromise = app.app.request('http://127.0.0.1/api/news/refresh', { method: 'POST', headers: hdr(token), body: '{}' });
    await started;
    const schedulerPromise = scheduler.runTickNow('news');
    releaseFetch();
    const [routeRes, schedRun] = await Promise.all([routePromise, schedulerPromise]);
    const routeBody = (await routeRes.json()) as Record<string, unknown>;
    const schedResult = ((schedRun.results.news as Record<string, unknown>).news ?? {}) as Record<string, unknown>;
    assert.equal(fetchCount, 1);
    assert.equal(relay.calls.length, 1);
    assert.ok(routeBody.status === 'completed' || routeBody.status === 'deduped');
    assert.ok(schedResult.deduped === true || schedResult.status === 'deduped' || schedResult.jobStatus === 'deduped');
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM news_items').get() as { c: number }).c, 1);

    let attempts = 0;
    const flaky: NewsFetchFn = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('network down');
      return new Response(rssWith('恢复新闻', 'https://offline.example/news/c2'), { status: 200 });
    };
    const failed = await runNewsQueueTick({ db, relayBridge: relay.bridge, now: NOW_AI, env: {}, fetchFn: flaky, cacheDir });
    assert.equal(failed.errors?.includes('离线源'), true);
    const recovered = await runNewsQueueTick({ db, relayBridge: relay.bridge, now: NOW_AI, env: {}, fetchFn: flaky, cacheDir });
    assert.equal(attempts, 2);
    assert.equal(recovered.ingested, 1);
  } finally {
    scheduler.stop();
    db.close();
    await relay.bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q4 R2 P1-1: default POST /api/news/refresh runs built-in collection without injected fetchFn or env paths', async (t) => {
  isolateEnv(t);
  const prevDbPath = process.env.WB_DB_PATH;
  delete process.env.WB_DB_PATH;
  const dataDir = resolve('./data');
  const cacheDir = resolve('./data/news-cache');
  const sourcesFile = join(cacheDir, 'news-sources.json');
  const hadDataDir = existsSync(dataDir);
  const hadCacheDir = existsSync(cacheDir);
  const prevSources = existsSync(sourcesFile) ? readFileSync(sourcesFile, 'utf8') : null;
  const origFetch = globalThis.fetch;
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'q4-p1-1', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const token = createUserApiToken(db, { userId: owner.id, name: 'q4-p1-1', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const offline = mockRelay({ online: false });
  let fetchCount = 0;
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      sourcesFile,
      JSON.stringify({ defaults: false, sources: [{ name: '默认源', url: 'https://default-p1.example/rss', category: '科技与职业' }] })
    );
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(rssWith('默认路径新闻', 'https://default-p1.example/news/1'), { status: 200 });
    }) as typeof globalThis.fetch;
    const app = createApiApp({ db, relayBridge: offline.bridge });
    const res = await app.app.request('http://127.0.0.1/api/news/refresh', { method: 'POST', headers: hdr(token), body: '{}' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(fetchCount, 1);
    assert.equal(body.ingested, 1);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM news_items').get() as { c: number }).c, 1);
  } finally {
    globalThis.fetch = origFetch;
    if (prevDbPath === undefined) delete process.env.WB_DB_PATH;
    else process.env.WB_DB_PATH = prevDbPath;
    db.close();
    await offline.bridge.close();
    if (prevSources !== null) writeFileSync(sourcesFile, prevSources);
    else if (!hadDataDir) rmSync(dataDir, { recursive: true, force: true });
    else if (!hadCacheDir) rmSync(cacheDir, { recursive: true, force: true });
    else rmSync(sourcesFile, { force: true });
  }
});

test('Q4 R2 P1-2: news summary success, failure, and in-flight update preserve translation and extra ai_cache_json fields', async (t) => {
  isolateEnv(t);
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'q4-p1-2', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const token = createUserApiToken(db, { userId: owner.id, name: 'q4-p1-2', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const ts = NOW_AI.toISOString();
  const insertItem = (id: string, title: string, aiCache: Record<string, unknown>) => {
    db.prepare('INSERT INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run(
      id, JSON.stringify({ id, title, source: '源', url: `https://p12.example/${id}` }), JSON.stringify(aiCache), ts, ts
    );
  };
  const app = createApiApp({ db, relayBridge: mockRelay({ online: false }).bridge });
  try {
    insertItem('p12_ok', '成功保留译文', { translation: '译文', titleZh: '中文题', ext: { keep: 1 }, error: '旧错' });
    const okRelay = mockRelay({ ask: () => '新摘要' });
    await runNewsQueueTick({ db, relayBridge: okRelay.bridge, now: NOW_AI, env: { WB_NEWS_BUILTIN_SOURCES: '0' } });
    const okCache = JSON.parse((db.prepare('SELECT ai_cache_json FROM news_items WHERE id = ?').get('p12_ok') as { ai_cache_json: string }).ai_cache_json) as Record<string, unknown>;
    assert.equal(okCache.status, 'ready');
    assert.equal(okCache.summary, '新摘要');
    assert.equal(okCache.translation, '译文');
    assert.equal(okCache.titleZh, '中文题');
    assert.deepEqual(okCache.ext, { keep: 1 });
    assert.equal('error' in okCache, false);
    const detail = (await (await app.app.request('http://127.0.0.1/api/news/p12_ok', { headers: hdr(token) })).json()) as { item: { translation: string; summary: string } };
    assert.equal(detail.item.translation, '译文');
    assert.equal(detail.item.summary, '新摘要');

    insertItem('p12_fail', '失败保留译文', { translation: '译文', ext: 'keep' });
    const failRelay = mockRelay({ ask: () => { throw new Error('summary boom'); } });
    await runNewsQueueTick({ db, relayBridge: failRelay.bridge, now: NOW_AI, env: { WB_NEWS_BUILTIN_SOURCES: '0' } });
    const failCache = JSON.parse((db.prepare('SELECT ai_cache_json FROM news_items WHERE id = ?').get('p12_fail') as { ai_cache_json: string }).ai_cache_json) as Record<string, unknown>;
    assert.equal(failCache.status, 'failed');
    assert.match(String(failCache.error), /summary boom/);
    assert.equal(failCache.translation, '译文');
    assert.equal(failCache.ext, 'keep');

    insertItem('p12_race', '在途更新译文', {});
    let started!: () => void;
    let release!: () => void;
    const startedP = new Promise<void>((res) => { started = res; });
    const gateP = new Promise<void>((res) => { release = res; });
    const raceRelay = mockRelay({ ask: async () => { started(); await gateP; return '在途摘要'; } });
    const tickP = runNewsQueueTick({ db, relayBridge: raceRelay.bridge, now: NOW_AI, env: { WB_NEWS_BUILTIN_SOURCES: '0' } });
    await startedP;
    db.prepare('UPDATE news_items SET ai_cache_json = ? WHERE id = ?').run(JSON.stringify({ translation: '在途译文', ext: 2 }), 'p12_race');
    release();
    await tickP;
    const raceCache = JSON.parse((db.prepare('SELECT ai_cache_json FROM news_items WHERE id = ?').get('p12_race') as { ai_cache_json: string }).ai_cache_json) as Record<string, unknown>;
    assert.equal(raceCache.status, 'ready');
    assert.equal(raceCache.summary, '在途摘要');
    assert.equal(raceCache.translation, '在途译文');
    assert.equal(raceCache.ext, 2);
  } finally {
    db.close();
    await app.relayBridge.close();
  }
});

test('Q4 R2 P1-3: manual learning/news bind authenticated actor, isolate locks, and keep scheduled tick owner-only', async (t) => {
  isolateEnv(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW_AI.getTime() });
  const { tmp, cacheDir } = newsFixture('p1-3-actor');
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'q4-p13-owner', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const member = createUser(db, { username: 'q4-p13-member', password: '{{SECRET_q1apass}}', role: 'member' });
  const noAiMember = createUser(db, { username: 'q4-p13-noai', password: '{{SECRET_q1apass}}', role: 'member', aiPolicy: { chat: false } });
  const ownerToken = createUserApiToken(db, { userId: owner.id, name: 'owner', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const memberToken = createUserApiToken(db, { userId: member.id, name: 'member', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const noAiToken = createUserApiToken(db, { userId: noAiMember.id, name: 'noai', scopes: ['full'], allowDirectWrite: true }).plainToken;
  const fetchFn: NewsFetchFn = async () => new Response(rssWith('成员新闻', 'https://offline.example/news/p13'), { status: 200 });
  let ownerStarted!: () => void;
  let releaseOwner!: () => void;
  const ownerStartedP = new Promise<void>((res) => { ownerStarted = res; });
  const ownerGateP = new Promise<void>((res) => { releaseOwner = res; });
  const relay = mockRelay({
    ask: async (opts) => {
      const payload = JSON.parse(String(opts.messages[1]!.content)) as { index?: number };
      if (opts.actor.userId === owner.id && payload.index === 1) {
        ownerStarted();
        await ownerGateP;
      }
      return strictCard(payload.index ?? 1, { id: `${opts.actor.username}_${payload.index ?? 1}` });
    },
  });
  const app = appWithNews({ db, relayBridge: relay.bridge, newsFetchFn: fetchFn, newsCacheDir: cacheDir });
  try {
    // 1) Owner has 4 ready cards, member has 0: noAiMember must not get owner's ready/already_generated; member generates own 4 cards.
    const ownerCards = [1, 2, 3, 4].map((i) => JSON.parse(strictCard(i, { id: `owner_seed_${i}` })));
    db.prepare('INSERT INTO learning_days (user_id, day, article_json, progress_json, status) VALUES (?, ?, ?, ?, ?)').run(
      owner.id, '2026-12-28', JSON.stringify({ items: ownerCards }), '{}', 'ready'
    );
    const deniedRes = await app.app.request('http://127.0.0.1/api/learning/retry', { method: 'POST', headers: hdr(noAiToken), body: '{}' });
    const deniedBody = (await deniedRes.json()) as Record<string, unknown>;
    assert.equal(deniedBody.skippedReason, 'forbidden');
    assert.notEqual(deniedBody.dayStatus, 'ready');
    assert.equal(relay.calls.length, 0);

    const memberRes = await app.app.request('http://127.0.0.1/api/learning/retry', { method: 'POST', headers: hdr(memberToken), body: '{}' });
    const memberBody = (await memberRes.json()) as Record<string, unknown>;
    assert.notEqual(memberBody.skippedReason, 'already_generated');
    assert.equal(memberBody.generated, 4);
    assert.equal(memberBody.dayStatus, 'ready');
    const memberRow = db.prepare('SELECT status FROM learning_days WHERE user_id = ? AND day = ?').get(member.id, '2026-12-28') as { status: string } | undefined;
    assert.equal(memberRow?.status, 'ready');

    // 2) Concurrent manual triggers for owner and member do not collide on locks or overwrite each other.
    db.prepare('DELETE FROM learning_days WHERE day = ?').run('2026-12-28');
    const ownerP = app.app.request('http://127.0.0.1/api/learning/retry', { method: 'POST', headers: hdr(ownerToken), body: '{}' });
    await ownerStartedP;
    const memberConcurrentBody = (await (await app.app.request('http://127.0.0.1/api/learning/retry', { method: 'POST', headers: hdr(memberToken), body: '{}' })).json()) as Record<string, unknown>;
    assert.equal(memberConcurrentBody.generated, 4);
    assert.equal(memberConcurrentBody.deduped, false);
    releaseOwner();
    const ownerConcurrentBody = (await (await ownerP).json()) as Record<string, unknown>;
    assert.equal(ownerConcurrentBody.generated, 4);

    // 3) Owner disables learning -> scheduled tick stops and never falls back to member.
    db.prepare('DELETE FROM learning_days WHERE day = ?').run('2026-12-28');
    db.prepare('UPDATE users SET module_flags_json = ? WHERE id = ?').run(JSON.stringify({ learning: false, news: true }), owner.id);
    const callsBeforeSched = relay.calls.length;
    const schedTick = await runDailyLearningTick({ db, relayBridge: relay.bridge, now: NOW_AI, env: {} });
    assert.equal(schedTick.skippedReason, 'module_disabled');
    assert.equal(schedTick.generated, 0);
    assert.equal(relay.calls.length, callsBeforeSched);

    // 4) News manual refresh by member without AI summary permission must not consume owner's summary quota.
    const newsRes = await app.app.request('http://127.0.0.1/api/news/refresh', { method: 'POST', headers: hdr(noAiToken), body: '{}' });
    const newsBody = (await newsRes.json()) as Record<string, unknown>;
    assert.equal(newsBody.ingested, 1);
    assert.equal(newsBody.summarized, 0);
    assert.equal(newsBody.skippedReason, 'forbidden');
    assert.equal(relay.calls.length, callsBeforeSched);
    const ownerQuota = db.prepare(`SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'news_ai_daily_quota'`).get(owner.id);
    assert.equal(ownerQuota, undefined);
  } finally {
    db.close();
    await relay.bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q4 learning: concurrent manual retry and scheduler tick run one strict 4-card model group', async (t) => {
  isolateEnv(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW_AI.getTime() });
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'q4-learn-c', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const token = createUserApiToken(db, { userId: owner.id, name: 'q4-learn-c', scopes: ['full'], allowDirectWrite: true }).plainToken;
  let startedResolve!: () => void;
  let release!: () => void;
  const started = new Promise<void>((res) => { startedResolve = res; });
  const gate = new Promise<void>((res) => { release = res; });
  const relay = mockRelay({
    ask: async (opts, index) => {
      if (index === 0) { startedResolve(); await gate; }
      const payload = JSON.parse(String(opts.messages[1]!.content)) as { index: number };
      return strictCard(payload.index);
    },
  });
  const app = createApiApp({ db, relayBridge: relay.bridge });
  const scheduler = createBackgroundScheduler({
    db, actionEngine: app.actionEngine, sseHub: app.sseHub, relayBridge: relay.bridge, env: { WB_DISABLE_PATROL: '1' },
  });
  try {
    const manualPromise = app.app.request('http://127.0.0.1/api/learning/retry', { method: 'POST', headers: hdr(token), body: '{}' });
    await started;
    const timerPromise = scheduler.runTickNow('learning');
    release();
    const [manualRes, timerRun] = await Promise.all([manualPromise, timerPromise]);
    const manualBody = (await manualRes.json()) as Record<string, unknown>;
    const timerResult = (timerRun.results.learning as Record<string, unknown>) ?? {};
    assert.equal(relay.calls.length, 4);
    assert.ok(manualBody.status === 'completed' || manualBody.status === 'deduped');
    assert.ok(timerResult.deduped === true || timerResult.jobStatus === 'deduped' || timerResult.status === 'deduped');
    const row = db.prepare('SELECT article_json, status FROM learning_days WHERE user_id = ? AND day = ?').get(owner.id, '2026-12-28') as { article_json: string; status: string };
    assert.equal(row.status, 'ready');
    const article = JSON.parse(row.article_json) as { items: Array<Record<string, unknown>> };
    assert.equal(article.items.length, 4);
    for (const card of article.items) {
      assert.ok(Array.isArray(card.quiz) && (card.quiz as unknown[]).length === 3);
      assert.ok(card.source);
    }
  } finally {
    scheduler.stop();
    db.close();
    await relay.bridge.close();
  }
});

test('Q4 learning: strict validation rejects prose/2-question/missing-source without placeholder rows', async (t) => {
  isolateEnv(t);
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'q4-learn-bad', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const cases: Array<{ day: string; reply: string }> = [
    { day: '2026-12-20', reply: '这是一段没有结构的学习散文，不应落库。' },
    { day: '2026-12-21', reply: JSON.stringify({ title: '两题卡', body: '正文', source: '源', quiz: [question(1), question(2)] }) },
    { day: '2026-12-22', reply: JSON.stringify({ title: '缺来源卡', body: '正文', quiz: [question(1), question(2), question(3)] }) },
  ];
  try {
    for (const item of cases) {
      const relay = mockRelay({ ask: () => item.reply });
      const res = await runDailyLearningTick({ db, relayBridge: relay.bridge, now: new Date(`${item.day}T10:05:00+08:00`), env: {} });
      assert.equal(res.executed, true);
      assert.equal(res.generated, 0);
      assert.ok((res.failed ?? 0) >= 1);
      assert.ok(res.error);
      assert.notEqual(res.status, 'ready');
      const row = db.prepare('SELECT article_json, status FROM learning_days WHERE user_id = ? AND day = ?').get(owner.id, item.day);
      assert.equal(row, undefined);
    }
  } finally {
    db.close();
  }
});

test('Q4 learning: resume 2 strict cards keeps ids/notes/order, hard rating enters next prompt, ready only at 4', async (t) => {
  isolateEnv(t);
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'q4-learn-resume', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  db.prepare('INSERT INTO learning_days (user_id, day, article_json, progress_json, status) VALUES (?, ?, ?, ?, ?)').run(
    owner.id, '2026-12-27', JSON.stringify({ id: 'prev', title: '前一日', body: '前日正文', source: '旧源', quiz: [question(1), question(2), question(3)] }), JSON.stringify({ rating: '偏难' }), 'ready'
  );
  const firstRelay = mockRelay({
    ask: (_opts, index) => {
      if (index >= 2) throw new Error('relay dropped');
      return strictCard(index + 1, { id: `keep_${index + 1}`, annotation: `原批注${index + 1}` });
    },
  });
  try {
    const first = await runDailyLearningTick({ db, relayBridge: firstRelay.bridge, now: new Date('2026-12-28T10:00:00+08:00'), env: {} });
    assert.equal(first.generated, 2);
    assert.ok(first.error);
    assert.equal(first.status, 'partial');
    assert.equal(firstRelay.calls.length, 3);
    for (const call of firstRelay.calls) assert.match(JSON.stringify(call.messages), /偏难|降低难度/);
    const partialRow = db.prepare('SELECT article_json, progress_json, status FROM learning_days WHERE user_id = ? AND day = ?').get(owner.id, '2026-12-28') as { article_json: string; progress_json: string; status: string };
    assert.equal(partialRow.status, 'partial');
    const partialCards = (JSON.parse(partialRow.article_json) as { items: Array<Record<string, unknown>> }).items;
    assert.deepEqual(partialCards.map((c) => c.id), ['keep_1', 'keep_2']);
    assert.deepEqual(partialCards.map((c) => c.annotation), ['原批注1', '原批注2']);
    db.prepare('UPDATE learning_days SET progress_json = ? WHERE user_id = ? AND day = ?').run(
      JSON.stringify({ byId: { keep_1: { notes: ['批注一'], rating: '偏难' }, keep_2: { notes: ['批注二'] } } }), owner.id, '2026-12-28'
    );

    const secondRelay = mockRelay({
      ask: (opts) => {
        const payload = JSON.parse(String(opts.messages[1]!.content)) as { index: number };
        return strictCard(payload.index, { id: `new_${payload.index}` });
      },
    });
    const second = await runDailyLearningTick({ db, relayBridge: secondRelay.bridge, now: new Date('2026-12-28T10:05:00+08:00'), env: {} });
    assert.equal(second.generated, 2);
    assert.equal(secondRelay.calls.length, 2);
    assert.equal(second.status, 'ready');
    for (const call of secondRelay.calls) assert.match(JSON.stringify(call.messages), /偏难|降低难度/);
    const finalRow = db.prepare('SELECT article_json, progress_json, status FROM learning_days WHERE user_id = ? AND day = ?').get(owner.id, '2026-12-28') as { article_json: string; progress_json: string; status: string };
    assert.equal(finalRow.status, 'ready');
    const cards = (JSON.parse(finalRow.article_json) as { items: Array<Record<string, unknown>> }).items;
    assert.deepEqual(cards.map((c) => c.id), ['keep_1', 'keep_2', 'new_3', 'new_4']);
    assert.deepEqual(cards.slice(0, 2).map((c) => c.annotation), ['原批注1', '原批注2']);
    assert.deepEqual(cards.slice(0, 2).map((c) => c.source), ['本地测试源', '本地测试源']);
    const progress = JSON.parse(finalRow.progress_json) as { byId: Record<string, { notes: string[] }> };
    assert.deepEqual(progress.byId.keep_1!.notes, ['批注一']);
    assert.deepEqual(progress.byId.keep_2!.notes, ['批注二']);
  } finally {
    db.close();
  }
});

test('Q4 isolation: independent news/learning module switches and global offline zero egress', async (t) => {
  isolateEnv(t);
  const { tmp, cacheDir } = newsFixture('switch');
  try {
    // learning on, news off: learning runs, news ingests public data but zero summaries.
    {
      const db = openDatabase(':memory:', { initSchema: true });
      const owner = createUser(db, { username: 'q4-sw1', password: '{{SECRET_q1apass}}', role: 'super_admin', moduleFlags: { news: false, learning: true } });
      const relay = mockRelay({ ask: (opts) => {
        const payload = JSON.parse(String(opts.messages[1]!.content)) as { index: number };
        return strictCard(payload.index);
      } });
      const fetchFn: NewsFetchFn = async () => new Response(rssWith('开关新闻', 'https://offline.example/news/s1'), { status: 200 });
      try {
        const learning = await runDailyLearningTick({ db, relayBridge: relay.bridge, now: NOW_AI, env: {} });
        assert.equal(learning.generated, 4);
        const news = await runNewsQueueTick({ db, relayBridge: relay.bridge, now: NOW_AI, env: {}, fetchFn, cacheDir });
        assert.equal(news.skippedReason, 'module_disabled');
        assert.equal(news.ingested, 1);
        assert.equal(news.summarized, 0);
        assert.equal(relay.calls.length, 4);
      } finally { db.close(); }
    }
    // news on, learning off: news summarizes, learning zero model calls.
    {
      const db = openDatabase(':memory:', { initSchema: true });
      createUser(db, { username: 'q4-sw2', password: '{{SECRET_q1apass}}', role: 'super_admin', moduleFlags: { news: true, learning: false } });
      const relay = mockRelay({ ask: () => '新闻摘要' });
      const fetchFn: NewsFetchFn = async () => new Response(rssWith('仅新闻', 'https://offline.example/news/s2'), { status: 200 });
      try {
        const news = await runNewsQueueTick({ db, relayBridge: relay.bridge, now: NOW_AI, env: {}, fetchFn, cacheDir });
        assert.equal(news.summarized, 1);
        const learning = await runDailyLearningTick({ db, relayBridge: relay.bridge, now: NOW_AI, env: {} });
        assert.equal(learning.skippedReason, 'module_disabled');
        assert.equal(learning.generated, 0);
        assert.equal(relay.calls.length, 1);
      } finally { db.close(); }
    }
    // Global offline switches stop both modules with zero fetch/model calls.
    for (const env of [{ WB_NEWS_DELIVERY: 'disabled' }, { WB_STANDALONE_DESKTOP: '1' }]) {
      const db = openDatabase(':memory:', { initSchema: true });
      createUser(db, { username: `q4-off-${Object.keys(env)[0]}`, password: '{{SECRET_q1apass}}', role: 'super_admin' });
      const relay = mockRelay();
      let fetchCalls = 0;
      const fetchFn: NewsFetchFn = async () => { fetchCalls += 1; return new Response(rssWith('不应采集', 'https://offline.example/news/off'), { status: 200 }); };
      try {
        const news = await runNewsQueueTick({ db, relayBridge: relay.bridge, now: NOW_AI, env, fetchFn, cacheDir });
        const learning = await runDailyLearningTick({ db, relayBridge: relay.bridge, now: NOW_AI, env });
        assert.equal(news.skippedReason, 'external_disabled');
        assert.equal(learning.skippedReason, 'external_disabled');
        assert.equal(fetchCalls, 0);
        assert.equal(relay.calls.length, 0);
      } finally { db.close(); }
    }
    // Explicit built-in news switch off disables collection even with a fetch function.
    {
      const db = openDatabase(':memory:', { initSchema: true });
      createUser(db, { username: 'q4-builtin-off', password: '{{SECRET_q1apass}}', role: 'super_admin' });
      const relay = mockRelay();
      let fetchCalls = 0;
      const fetchFn: NewsFetchFn = async () => { fetchCalls += 1; return new Response(rssWith('不应采集', 'https://offline.example/news/sw0'), { status: 200 }); };
      try {
        const news = await runNewsQueueTick({ db, relayBridge: relay.bridge, now: NOW_AI, env: { WB_NEWS_BUILTIN_SOURCES: '0' }, fetchFn, cacheDir });
        assert.equal(news.ingested, 0);
        assert.equal(fetchCalls, 0);
      } finally { db.close(); }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q4 scheduler: default sync skips SiYuan while calendar sync continues; explicit env opt-in preserved', async (t) => {
  isolateEnv(t);
  const tmp = mkdtempSync(join(tmpdir(), 'wb040-q4-sync-'));
  const syncFile = join(tmp, 'sync.json');
  const sampleIcs = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:q4-cal-1', 'SUMMARY:日历同步保留', 'DTSTART:20261228T100000Z', 'DTEND:20261228T110000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  writeFileSync(syncFile, JSON.stringify({
    siyuan: { enabled: true, token: 'q4-token', rootPath: '/Root', baseUrl: 'https://siyuan.invalid', fail: true },
    calendar: { enabled: true, source: 'ical', icalText: sampleIcs },
  }));
  const db = openDatabase(':memory:', { initSchema: true });
  const owner = createUser(db, { username: 'q4-sync', password: '{{SECRET_q1apass}}', role: 'super_admin' });
  const relay = mockRelay();
  const app = createApiApp({ db, relayBridge: relay.bridge });
  const scheduler = createBackgroundScheduler({
    db, actionEngine: app.actionEngine, sseHub: app.sseHub, relayBridge: relay.bridge,
    env: { WB_DISABLE_PATROL: '1', WB_SYNC_FILE: syncFile }, legacyAppDir: FIXTURE_DIR,
  });
  const schedulerOptIn = createBackgroundScheduler({
    db, actionEngine: app.actionEngine, sseHub: app.sseHub, relayBridge: relay.bridge,
    env: { WB_DISABLE_PATROL: '1', WB_SYNC_FILE: syncFile, WB_SIYUAN_SYNC_ENABLED: '1' }, legacyAppDir: FIXTURE_DIR,
  });
  try {
    const run = await scheduler.runTickNow('sync');
    const sync = run.results.sync as Record<string, unknown>;
    const skippedSiyuan = sync.siyuan as { executed: boolean; skippedReason?: string };
    assert.equal(skippedSiyuan.executed, false);
    assert.equal(skippedSiyuan.skippedReason, 'default_disabled');
    const calendar = sync.calendar as { executed: boolean; skippedReason?: string };
    assert.equal(calendar.executed, false);
    assert.equal(calendar.skippedReason, 'frozen_in_oss');
    const eventCount = db.prepare('SELECT COUNT(*) AS cnt FROM events WHERE owner_id = ?').get(owner.id) as { cnt: number };
    assert.equal(eventCount.cnt, 0);

    const optInRun = await schedulerOptIn.runTickNow('sync');
    const optInSync = optInRun.results.sync as Record<string, unknown>;
    assert.ok(optInSync.siyuan && typeof optInSync.siyuan === 'object');
    const optInCalendar = optInSync.calendar as { executed: boolean; skippedReason?: string };
    assert.equal(optInCalendar.executed, false);
    assert.equal(optInCalendar.skippedReason, 'frozen_in_oss');
    const eventCountAfter = db.prepare('SELECT COUNT(*) AS cnt FROM events WHERE owner_id = ?').get(owner.id) as { cnt: number };
    assert.equal(eventCountAfter.cnt, 0);
  } finally {
    scheduler.stop();
    schedulerOptIn.stop();
    db.close();
    await relay.bridge.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
