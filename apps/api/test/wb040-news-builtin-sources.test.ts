import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiApp } from '../src/app.js';
import type { RelayAskOptions, RelayBridge } from '../src/ai/relay-bridge.js';
import { createUser, createUserApiToken } from '../src/auth/service.js';
import { openDatabase } from '../src/db/client.js';
import { ingestNewsBatch, resolveNewsImageFile } from '../src/jobs/news-cache.js';
import { NewsParseError, parseAtomFeed, parseBilibiliJson, parseHtmlList, parseNewsSourcePayload, parseRssFeed, parseSearchJson, registerNewsSourceParser } from '../src/jobs/news-source-formats.js';
import { DEFAULT_NEWS_SOURCES, collectBuiltinNews, loadNewsSourcesConfig } from '../src/jobs/news-sources.js';
import { runNewsQueueTick } from '../src/jobs/scheduler.js';
// WB-040 item 16: built-in cross-platform news sources, writable cache and unified ingest. Offline synthetic fixtures only.
const NOW = new Date('2026-12-28T00:00:00.000Z');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const RSS = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>合成 RSS</title><item><title><![CDATA[合成标题 & 测试]]></title><link>https://news.example.org/posts/1#frag</link><guid>guid-1</guid><pubDate>Sat, 19 Dec 2026 05:53:10 GMT</pubDate><description><![CDATA[<p>摘要 &amp; 说明</p><script>bad()</script>]]></description><content:encoded><![CDATA[<div><p>正文第一段 &amp; 实体</p><img src="https://cdn.example.org/body.png"></div>]]></content:encoded><media:content url="https://cdn.example.org/media.png" type="image/png"/><enclosure url="https://cdn.example.org/enc.jpg" type="image/jpeg"/></item><item><title>实体 &amp; 转义</title><link>https://news.example.org/posts/2</link><pubDate>2026-12-20T08:00:00Z</pubDate><description><![CDATA[<p>第二条正文</p><img src="http://192.168.1.2/private.png"><img src="javascript:alert(1)">]]></description><media:thumbnail url="file:///etc/passwd"/></item><item><title>危险链接</title><link>javascript:alert(1)</link></item></channel></rss>`;
const ATOM = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>合成 Atom</title><entry><title>Atom 条目一</title><link rel="self" href="https://atom.example.org/self/1"/><link rel="alternate" type="text/html" href="https://atom.example.org/posts/1"/><id>urn:uuid:1</id><published>2026-12-20T08:00:00Z</published><updated>2026-12-21T09:30:00+08:00</updated><summary type="html">&lt;p&gt;摘要 &amp;amp; 内容&lt;/p&gt;</summary><content type="html">&lt;div&gt;&lt;p&gt;Atom 正文&lt;/p&gt;&lt;img src="https://cdn.example.org/atom.png"/&gt;&lt;/div&gt;</content></entry></feed>`;
const rssWith = (title: string, link: string, extra = ''): string => `<?xml version="1.0"?><rss version="2.0"><channel><title>源</title><item><title>${title}</title><link>${link}</link><pubDate>Sat, 19 Dec 2026 05:53:10 GMT</pubDate><description><![CDATA[<p>正文 ${title}</p>]]></description>${extra}</item></channel></rss>`;
const auth = (token: string): Record<string, string> => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });
const pngResponse = (): Response => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
function mockRelay(): { bridge: RelayBridge; calls: RelayAskOptions[] } {
  const calls: RelayAskOptions[] = [];
  const bridge = {
    isOnline: () => true, ask: async (opts: RelayAskOptions) => { calls.push(opts); return `合成新闻摘要 ${calls.length}`; },
    getCatalog: () => ({ defaultModel: 'mock/model', models: [{ id: 'mock/model', label: 'Mock' }], updatedAt: '', agent: null }),
    getConnectedAgent: () => null, take: async () => null, reply: () => ({ ok: true as const }),
    updateCatalog: () => ({ defaultModel: 'mock/model', models: [], updatedAt: '', agent: null }), close: () => {},
  };
  return { bridge: bridge as unknown as RelayBridge, calls };
}
test('N1 formats: RSS 2.0 CDATA/entities/images and Atom 1.0 link/date/body with malformed XML errors', () => {
  const meta = { source: '合成RSS', category: '科技与职业' }; const items = parseRssFeed(RSS, meta, NOW); assert.equal(items.length, 2);
  const first = items[0]!;
  assert.equal(first.title, '合成标题 & 测试'); assert.equal(first.url, 'https://news.example.org/posts/1#frag');
  assert.equal(first.publishedAt, '2026-12-19T05:53:10.000Z'); assert.match(first.id, /^[0-9a-f]{24}$/);
  assert.equal(first.source, '合成RSS'); assert.equal(first.category, '科技与职业'); assert.match(first.excerpt, /摘要 & 说明/); assert.match(first.body, /正文第一段 & 实体/);
  assert.equal(first.body.includes('bad()') || first.body.includes('<p>'), false); assert.equal(first.imageSource, 'https://cdn.example.org/media.png');
  assert.equal(items[1]!.title, '实体 & 转义'); assert.equal(items[1]!.imageSource, undefined);
  assert.notEqual(items[1]!.id, first.id); assert.equal(parseRssFeed(RSS, meta, NOW)[0]!.id, first.id);
  const atom = parseAtomFeed(ATOM, { source: '合成Atom', category: '兴趣与生活' }, NOW); assert.equal(atom.length, 1);
  assert.equal(atom[0]!.title, 'Atom 条目一'); assert.equal(atom[0]!.url, 'https://atom.example.org/posts/1'); assert.equal(atom[0]!.publishedAt, '2026-12-20T08:00:00.000Z');
  assert.match(atom[0]!.excerpt, /摘要 & 内容/); assert.match(atom[0]!.body, /Atom 正文/); assert.equal(atom[0]!.imageSource, 'https://cdn.example.org/atom.png');
  assert.throws(() => parseRssFeed('<rss><channel><item><title>未闭合', meta, NOW), NewsParseError);
  assert.throws(() => parseAtomFeed('', meta, NOW), NewsParseError);
  assert.throws(() => parseNewsSourcePayload('<rss><channel></channel></rss>', 'rss', meta, NOW), NewsParseError);
});
test('N1 formats: collect.py special JSON/HTML sources, unsafe link filtering and parser registry', () => {
  const bili = parseBilibiliJson(JSON.stringify({ data: { list: [
    { title: '哔哩 <em>热榜</em>', bvid: 'BV1xx', pubdate: 1766200000, desc: '视频简介', pic: 'https://cdn.example.org/bili.jpg' },
    { title: '私网图', bvid: 'BV2xx', pubdate: 1766200100, desc: '第二条', pic: 'http://192.168.1.2/a.png' },
  ] } }), { source: '哔哩哔哩', category: '兴趣与生活' }, NOW);
  assert.equal(bili.length, 2); assert.equal(bili[0]!.url, 'https://www.bilibili.com/video/BV1xx'); assert.match(bili[0]!.title, /热榜/);
  assert.equal(bili[0]!.title.includes('<em>'), false); assert.equal(bili[0]!.imageSource, 'https://cdn.example.org/bili.jpg'); assert.equal(bili[0]!.channel, '热榜');
  assert.equal(bili[0]!.heat, 100); assert.equal(bili[1]!.imageSource, undefined); assert.equal(bili[1]!.heat, 92);
  assert.throws(() => parseBilibiliJson('{broken', { source: 'x' }, NOW), NewsParseError);
  const search = parseSearchJson(JSON.stringify({ results: [
    { title: '合成搜索结果', url: 'https://search.example.org/a', content: '搜索正文', publishedDate: '2026-12-22T00:00:00Z' },
    { title: '恶意链接', url: 'javascript:alert(1)', content: 'bad' }, { title: '内网链接', url: 'http://10.0.0.8/secret', content: 'bad' },
    { title: '文件链接', url: 'file:///etc/passwd', content: 'bad' },
  ] }), { source: '主动搜索', category: '科技与职业' }, NOW);
  assert.equal(search.length, 1); assert.equal(search[0]!.source, 'search.example.org'); assert.equal(search[0]!.channel, '搜索'); assert.equal(search[0]!.publishedAt, '2026-12-22T00:00:00.000Z');
  const html = parseHtmlList('<ul><li><a href="https://html.example.org/a">HTML &amp; 条目</a></li><li><a href="javascript:alert(1)">坏</a></li></ul>', { source: 'HTML源', category: '全球与社会' }, NOW);
  assert.equal(html.length, 1); assert.equal(html[0]!.title, 'HTML & 条目'); assert.equal(html[0]!.url, 'https://html.example.org/a');
  registerNewsSourceParser('custom-rss', (payload, meta, now) => parseRssFeed(payload, meta, now));
  const custom = parseNewsSourcePayload(rssWith('自定义解析', 'https://custom.example.org/1'), 'custom-rss', { source: '自定义' }, NOW);
  assert.equal(custom.length, 1); assert.equal(custom[0]!.title, '自定义解析');
});
test('N1 sources: per-source failure/timeout falls back to cache and offline keeps all items', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'wb040-news-cache-'));
  const sources = [
    { name: '正常源', category: '科技与职业', url: 'https://good.example/rss' }, { name: '失败源', category: '科技与职业', url: 'https://bad.example/rss' },
    { name: '慢源', category: '科技与职业', url: 'https://slow.example/rss' },
  ];
  let mode: 'ok' | 'partial' | 'malformed' | 'offline' = 'ok';
  const fetchFn = async (url: string): Promise<Response> => {
    if (url.includes('slow.example')) return new Promise<Response>(() => {});
    if (mode === 'offline') throw new Error('network down');
    if (url.includes('bad.example')) return new Response('err', { status: 500 });
    if (url.includes('cdn.example.org')) return pngResponse();
    if (mode === 'malformed') return new Response('<rss><channel><item><title>坏', { status: 200 });
    if (mode === 'partial') return new Response(rssWith('缓存源旧闻', 'https://good.example/a') + rssWith('新增条目', 'https://good.example/b'), { status: 200 });
    return new Response(rssWith('缓存源新闻', 'https://good.example/a', '<enclosure url="https://cdn.example.org/a.png" type="image/png"/>'), { status: 200 });
  };
  try {
    const first = await collectBuiltinNews({ cacheDir, sources, fetchFn, timeoutMs: 20, downloadImages: true, now: NOW });
    assert.deepEqual(first.errors.sort(), ['失败源', '慢源'].sort());
    const good = first.sources.find((s) => s.name === '正常源')!;
    assert.equal(good.ok, true); assert.equal(good.fromCache, false); assert.equal(first.items.length, 1);
    const item = first.items[0]!; assert.equal(item.title, '缓存源新闻');
    assert.match(item.image ?? '', /^[0-9a-f]{24}\.png$/); assert.ok(existsSync(join(cacheDir, 'images', item.image!)));
    mode = 'malformed';
    const malformed = await collectBuiltinNews({ cacheDir, sources, fetchFn, timeoutMs: 20, downloadImages: true, now: NOW });
    assert.ok(malformed.errors.includes('正常源')); assert.equal(malformed.items[0]?.id, item.id); assert.equal(malformed.items[0]?.image, item.image);
    assert.equal(malformed.sources.find((s) => s.name === '正常源')!.fromCache, true);
    mode = 'partial';
    const partial = await collectBuiltinNews({ cacheDir, sources, fetchFn, timeoutMs: 20, downloadImages: true, now: NOW });
    assert.deepEqual(partial.items.map((i) => i.title).sort(), ['新增条目', '缓存源旧闻'].sort()); assert.ok(partial.errors.includes('失败源')); assert.ok(partial.errors.includes('慢源'));
    mode = 'offline';
    const offline = await collectBuiltinNews({ cacheDir, sources, fetchFn, timeoutMs: 20, downloadImages: true, now: NOW });
    assert.deepEqual(offline.errors.sort(), ['失败源', '正常源', '慢源'].sort()); assert.deepEqual(offline.items.map((i) => i.title).sort(), ['新增条目', '缓存源旧闻'].sort());
    assert.equal(offline.sources.find((s) => s.name === '正常源')!.fromCache, true);
  } finally { rmSync(cacheDir, { recursive: true, force: true }); }
  assert.ok(DEFAULT_NEWS_SOURCES.length >= 12); assert.ok(DEFAULT_NEWS_SOURCES.some((s) => s.name === 'IT之家'));
  assert.ok(DEFAULT_NEWS_SOURCES.some((s) => s.name === '哔哩哔哩' && s.format === 'bilibili')); assert.equal(DEFAULT_NEWS_SOURCES.some((s) => s.url.includes('/home/')), false);
  const cfgDir = mkdtempSync(join(tmpdir(), 'wb040-news-cfg-'));
  try {
    writeFileSync(join(cfgDir, 'news-sources.json'), JSON.stringify({ sources: [{ name: 'IT之家', enabled: false }, { name: '自定义源', url: 'https://custom.example/rss', category: '兴趣与生活' }] }));
    const loaded = loadNewsSourcesConfig(cfgDir);
    assert.equal(loaded.some((s) => s.name === 'IT之家'), false); assert.ok(loaded.some((s) => s.name === '自定义源' && s.url === 'https://custom.example/rss')); assert.ok(loaded.some((s) => s.name === 'BBC'));
  } finally { rmSync(cfgDir, { recursive: true, force: true }); }
});
test('N1 images: cache image served byte-identically, traversal blocked, NEWS_DIR still readable', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wb040-news-img-')); const cacheDir = join(tmp, 'cache'); const externalDir = join(tmp, 'external');
  mkdirSync(join(externalDir, 'images'), { recursive: true });
  writeFileSync(join(externalDir, 'images', 'legacy.png'), PNG); writeFileSync(join(tmp, 'secret.png'), Buffer.from('secret'));
  const fetchFn = async (url: string): Promise<Response> => {
    if (url === 'https://cdn.example.org/cover.png') return pngResponse();
    if (url === 'https://img.example/rss') return new Response(rssWith('带图新闻', 'https://img.example/news/1', '<enclosure url="https://cdn.example.org/cover.png" type="image/png"/>'), { status: 200 });
    throw new Error('unexpected url');
  };
  const collected = await collectBuiltinNews({ cacheDir, sources: [{ name: '图片源', url: 'https://img.example/rss' }], fetchFn, timeoutMs: 100, downloadImages: true, now: NOW });
  assert.equal(collected.items.length, 1); const item = collected.items[0]!; assert.ok(item.image);
  assert.deepEqual(readFileSync(join(cacheDir, 'images', item.image!)), PNG); assert.ok(resolveNewsImageFile(item.image!, { cacheDir, externalNewsDir: externalDir }));
  for (const bad of ['../secret.png', '/etc/passwd', '..%2fsecret.png']) assert.equal(resolveNewsImageFile(bad, { cacheDir, externalNewsDir: externalDir }), null);
  let symlinked = false;
  try { symlinkSync(join(tmp, 'secret.png'), join(cacheDir, 'images', 'escape.png')); symlinked = true; } catch { /* symlink unavailable */ }
  if (symlinked) assert.equal(resolveNewsImageFile('escape.png', { cacheDir, externalNewsDir: externalDir }), null);
  const db = openDatabase(':memory:', { initSchema: true }); let api: ReturnType<typeof createApiApp> | null = null;
  const prevCache = process.env.WB_NEWS_CACHE_DIR; const prevNews = process.env.NEWS_DIR;
  process.env.WB_NEWS_CACHE_DIR = cacheDir; process.env.NEWS_DIR = externalDir;
  try {
    const owner = createUser(db, { username: 'n1-owner', password: 'test-pass-1234', role: 'super_admin' });
    const token = createUserApiToken(db, { userId: owner.id, name: 'n1', scopes: ['full'], allowDirectWrite: true });
    api = createApiApp({ db, edition: 'personal' }); assert.equal(ingestNewsBatch(db, collected.items, { now: NOW }).inserted, 1);
    const list = await api.app.request('http://127.0.0.1/api/news', { headers: auth(token.plainToken) });
    const body = (await list.json()) as { items: Array<{ imageUrl: string; id: string }> };
    assert.equal(list.status, 200); assert.equal(body.items[0]!.imageUrl, `/api/news/image/${encodeURIComponent(item.image!)}`);
    const img = await api.app.request(`http://127.0.0.1/api/news/image/${encodeURIComponent(item.image!)}`, { headers: auth(token.plainToken) });
    assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
    for (const bad of ['../secret.png', '..%2Fsecret.png', '..%252Fsecret.png']) {
      const res = await api.app.request(`http://127.0.0.1/api/news/image/${bad}`, { headers: auth(token.plainToken) });
      assert.ok([400, 404].includes(res.status), `${bad} -> ${res.status}`);
    }
    const legacy = await api.app.request('http://127.0.0.1/api/news/image/legacy.png', { headers: auth(token.plainToken) });
    assert.equal(legacy.status, 200); assert.deepEqual(Buffer.from(await legacy.arrayBuffer()), PNG);
  } finally {
    if (api) await api.relayBridge.close(); db.close();
    if (prevCache === undefined) delete process.env.WB_NEWS_CACHE_DIR; else process.env.WB_NEWS_CACHE_DIR = prevCache;
    if (prevNews === undefined) delete process.env.NEWS_DIR; else process.env.NEWS_DIR = prevNews;
    rmSync(tmp, { recursive: true, force: true });
  }
});
test('N1 chain: ingest dedupes and preserves AI/user state; offline read/favorite/archive then assistant summarizes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wb040-news-chain-')); const cacheDir = join(tmp, 'cache'); const db = openDatabase(':memory:', { initSchema: true });
  let api: ReturnType<typeof createApiApp> | null = null; const prevCache = process.env.WB_NEWS_CACHE_DIR; const prevNews = process.env.NEWS_DIR;
  process.env.WB_NEWS_CACHE_DIR = cacheDir; delete process.env.NEWS_DIR;
  try {
    const owner = createUser(db, { username: 'n1-chain', password: 'test-pass-1234', role: 'super_admin' });
    const token = createUserApiToken(db, { userId: owner.id, name: 'n1-chain', scopes: ['full'], allowDirectWrite: true });
    api = createApiApp({ db, edition: 'personal' });
    const fetchFn = async (url: string): Promise<Response> => {
      if (url === 'https://chain.example/rss') return new Response(rssWith('离线新闻', 'https://chain.example/news/1'), { status: 200 });
      throw new Error('unexpected url');
    };
    const collected = await collectBuiltinNews({ cacheDir, sources: [{ name: '离线源', url: 'https://chain.example/rss' }], fetchFn, timeoutMs: 100, downloadImages: false, now: NOW });
    assert.equal(collected.items.length, 1); const item = collected.items[0]!;
    assert.deepEqual(ingestNewsBatch(db, collected.items, { now: NOW }), { received: 1, inserted: 1, updated: 0, deduped: 0, skipped: 0 });
    const listBody = (await (await api.app.request('http://127.0.0.1/api/news', { headers: auth(token.plainToken) })).json()) as { items: Array<{ id: string; title: string }> };
    assert.equal(listBody.items[0]!.title, '离线新闻');
    const detail = (await (await api.app.request(`http://127.0.0.1/api/news/${item.id}`, { headers: auth(token.plainToken) })).json()) as { item: { body: string; summary: string } };
    assert.match(detail.item.body, /正文 离线新闻/); assert.equal(detail.item.summary, '');
    const stateRes = await api.app.request(`http://127.0.0.1/api/news/${item.id}/state`, { method: 'POST', headers: auth(token.plainToken), body: JSON.stringify({ read: true, favorite: true, later: true, archived: true, notes: '我的笔记' }) });
    assert.equal(stateRes.status, 200);
    assert.equal(ingestNewsBatch(db, [collected.items[0]!], { now: NOW }).deduped, 1); assert.equal(ingestNewsBatch(db, [{ ...item, id: 'other_id' }], { now: NOW }).inserted, 0);
    assert.equal(ingestNewsBatch(db, [{ title: '' }, null, 'x'], { now: NOW }).skipped, 3); assert.equal((db.prepare('SELECT COUNT(*) AS c FROM news_items').get() as { c: number }).c, 1);
    const { bridge, calls } = mockRelay();
    const tick = await runNewsQueueTick({ db, relayBridge: bridge, now: new Date('2026-12-28T10:05:00+08:00'), env: {} });
    assert.equal(tick.summarized, 1); assert.equal(calls.length, 1);
    const aiBefore = (db.prepare('SELECT ai_cache_json FROM news_items WHERE id = ?').get(item.id) as { ai_cache_json: string }).ai_cache_json; assert.match(aiBefore, /合成新闻摘要/);
    const row = db.prepare('SELECT data_json FROM news_items WHERE id = ?').get(item.id) as { data_json: string }; const data = JSON.parse(row.data_json) as Record<string, unknown>;
    data.titleZh = '既有中文标题'; data.translation = '既有译文'; data.summary = '既有摘要';
    db.prepare('UPDATE news_items SET data_json = ? WHERE id = ?').run(JSON.stringify(data), item.id);
    const stateBefore = (db.prepare('SELECT state_json FROM news_user_states WHERE item_id = ?').get(item.id) as { state_json: string }).state_json;
    assert.equal(ingestNewsBatch(db, [{ ...item, title: '刷新后的标题', body: '刷新后的正文' }], { now: NOW }).updated, 1);
    const after = db.prepare(`SELECT n.data_json, n.ai_cache_json, s.state_json FROM news_items n LEFT JOIN news_user_states s ON s.item_id = n.id WHERE n.id = ?`).get(item.id) as { data_json: string; ai_cache_json: string; state_json: string };
    const afterData = JSON.parse(after.data_json) as Record<string, unknown>;
    assert.equal(afterData.title, '刷新后的标题'); assert.equal(afterData.body, '刷新后的正文'); assert.equal(afterData.titleZh, '既有中文标题'); assert.equal(afterData.translation, '既有译文'); assert.equal(afterData.summary, '既有摘要');
    assert.equal(after.ai_cache_json, aiBefore); assert.equal(after.state_json, stateBefore);
    const finalItem = ((await (await api.app.request(`http://127.0.0.1/api/news/${item.id}`, { headers: auth(token.plainToken) })).json()) as { item: { title: string; titleZh: string; translation: string; summary: string; read: boolean; favorite: boolean; archived: boolean; notes: string } }).item;
    assert.equal(finalItem.title, '刷新后的标题'); assert.equal(finalItem.titleZh, '既有中文标题'); assert.equal(finalItem.translation, '既有译文'); assert.match(finalItem.summary, /合成新闻摘要/);
    assert.deepEqual([finalItem.read, finalItem.favorite, finalItem.archived, finalItem.notes], [true, true, true, '我的笔记']);
  } finally {
    if (api) await api.relayBridge.close(); db.close();
    if (prevCache === undefined) delete process.env.WB_NEWS_CACHE_DIR; else process.env.WB_NEWS_CACHE_DIR = prevCache;
    if (prevNews === undefined) delete process.env.NEWS_DIR; else process.env.NEWS_DIR = prevNews;
    rmSync(tmp, { recursive: true, force: true });
  }
});
test('N1 ingest: same-batch and cross-batch ID/URL conflicts are skipped; URL remap frees old key', () => {
  const db = openDatabase(':memory:', { initSchema: true });
  try {
    const owner = createUser(db, { username: 'n1-conflict', password: 'test-pass-1234', role: 'super_admin' });
    const a = { id: 'conflict_a', title: 'A 标题', url: 'https://conflict.example/A', body: 'A 正文', source: '源' };
    const b = { id: 'conflict_b', title: 'B 标题', url: 'https://conflict.example/B', body: 'B 正文', source: '源' };
    assert.deepEqual(ingestNewsBatch(db, [a, b, { ...a, title: '坏标题', body: '坏正文', url: 'https://conflict.example/B' }], { now: NOW }),
      { received: 3, inserted: 2, updated: 0, deduped: 0, skipped: 1 });
    db.prepare('UPDATE news_items SET ai_cache_json = ? WHERE id = ?').run('{"summary":"A AI"}', 'conflict_a');
    db.prepare('UPDATE news_items SET ai_cache_json = ? WHERE id = ?').run('{"summary":"B AI"}', 'conflict_b');
    db.prepare('INSERT INTO news_user_states (user_id, item_id, state_json, chat_json, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(owner.id, 'conflict_a', '{"read":true,"favorite":true,"notes":"A 状态"}', '[]', NOW.toISOString());
    const snapshot = () => db.prepare('SELECT n.id, n.data_json, n.ai_cache_json, n.last_seen_at, s.state_json FROM news_items n LEFT JOIN news_user_states s ON s.item_id = n.id ORDER BY n.id').all();
    const before = snapshot();
    for (const url of ['https://conflict.example/B', 'https://conflict.example/B/#update']) {
      assert.equal(ingestNewsBatch(db, [{ ...a, title: '覆盖标题', body: '覆盖正文', url }], { now: new Date('2026-12-29T00:00:00.000Z') }).skipped, 1);
    }
    assert.deepEqual(snapshot(), before);
    assert.equal(ingestNewsBatch(db, [{ ...a, url: 'https://conflict.example/C' }], { now: NOW }).updated, 1);
    const changed = JSON.parse((db.prepare('SELECT data_json FROM news_items WHERE id = ?').get('conflict_a') as { data_json: string }).data_json) as Record<string, unknown>;
    assert.equal(changed.url, 'https://conflict.example/C');
    assert.equal(ingestNewsBatch(db, [{ ...a, url: 'https://conflict.example/C' }], { now: NOW }).deduped, 1);
    assert.deepEqual(ingestNewsBatch(db, [{ id: 'conflict_c', title: 'C 标题', url: 'https://conflict.example/A', body: 'C 正文', source: '源' }], { now: NOW }),
      { received: 1, inserted: 1, updated: 0, deduped: 0, skipped: 0 });
    const urls = db.prepare(`SELECT json_extract(data_json, '$.url') AS url FROM news_items ORDER BY id`).all() as Array<{ url: string }>;
    assert.deepEqual(urls.map((r) => r.url), ['https://conflict.example/C', 'https://conflict.example/B', 'https://conflict.example/A']);
  } finally { db.close(); }
});
