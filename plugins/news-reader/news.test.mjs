import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../app/server.mjs';

const originalFetch = globalThis.fetch;
const ENV_KEYS = ['NEWS_DIR', 'HERMES_URL', 'HERMES_TOKEN', 'WB_PASSWORD_FILE', 'WB_MODE', 'DATA_DIR'];

function snapshotEnv() {
  const values = {};
  for (const key of ENV_KEYS) values[key] = process.env[key];
  return values;
}

function restoreEnv(values) {
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}

function hoursAgo(hours) {
  return new Date(Date.now() - hours * 3600 * 1000).toISOString();
}

function item(overrides = {}) {
  return {
    id: '000000000000000000000001',
    title: '默认新闻标题',
    source: '测试来源',
    url: 'https://example.test/news/1',
    category: '科技与职业',
    channel: 'RSS',
    publishedAt: hoursAgo(1),
    excerpt: '这是一段摘要。',
    body: '这是新闻正文第一段。\\n\\n这是第二段。',
    image: null,
    heat: 50,
    titleZh: '',
    summary: '预计算摘要',
    tags: ['测试'],
    ...overrides,
  };
}

function writeFeed(newsDir, items, { updatedAt = new Date().toISOString(), errors = [] } = {}) {
  mkdirSync(newsDir, { recursive: true });
  writeFileSync(
    join(newsDir, 'current.json'),
    JSON.stringify({ updatedAt, errors, items })
  );
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function close(server) {
  await new Promise(resolve => server.close(resolve));
}

async function withApp(fn, { setup, env = {}, publicSetup } = {}) {
  const savedEnv = snapshotEnv();
  const root = mkdtempSync(join(tmpdir(), 'work-news-test-'));
  const dataDir = join(root, 'data');
  const newsDir = join(root, 'news');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(newsDir, { recursive: true });
  let server = null;
  try {
    restoreEnv({});
    process.env.NEWS_DIR = newsDir;
    if (env) {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    if (publicSetup) publicSetup(dataDir);
    if (setup) setup({ root, dataDir, newsDir });
    server = createApp(dataDir);
    const port = await listen(server);
    const base = `http://127.0.0.1:${port}`;
    await fn({
      root,
      dataDir,
      newsDir,
      port,
      base,
      server,
      close: async () => {
        if (server) {
          await close(server);
          server = null;
        }
      },
      reopen: async () => {
        if (server) {
          await close(server);
          server = null;
        }
        server = createApp(dataDir);
        const nextPort = await listen(server);
        return { port: nextPort, base: `http://127.0.0.1:${nextPort}` };
      },
    });
  } finally {
    if (server) {
      try { await close(server); } catch { /* best effort */ }
    }
    try { restoreEnv(savedEnv); } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true });
    globalThis.fetch = originalFetch;
  }
}

async function jsonRequest(base, path, options = {}) {
  const response = await fetch(base + path, options);
  const text = await response.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = text; }
  }
  return { status: response.status, headers: response.headers, body };
}

function postJson(base, path, value, extraHeaders = {}) {
  return jsonRequest(base, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(value),
  });
}

function patchJson(base, path, value, extraHeaders = {}) {
  return jsonRequest(base, path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(value),
  });
}

function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: text,
          json,
        });
      });
    });
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function installHermesMock(replyFactory) {
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const urlText = String(url);
    if (!urlText.startsWith('http://hermes.test')) {
      return originalFetch(url, init);
    }
    const parsedBody = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const entry = {
      url: urlText,
      method: init.method,
      headers: init.headers || {},
      body: parsedBody,
    };
    requests.push(entry);
    const content = typeof replyFactory === 'function' ? replyFactory(entry) : replyFactory;
    if (content instanceof Error) {
      return {
        ok: false,
        status: 502,
        json: async () => ({ error: { message: content.message } }),
      };
    }
    if (content && typeof content === 'object' && content.__status) {
      return {
        ok: false,
        status: content.__status,
        json: async () => ({ error: { message: 'upstream failure' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { role: 'assistant', content: String(content) } }],
      }),
    };
  };
  return requests;
}

function promptText(requestEntry) {
  return requestEntry.body.messages.map(message => String(message.content || '')).join('\n');
}

test('news APIs, media and static assets require login and same-origin writes', async () => {
  await withApp(async ({ base, close: closeFirst }) => {
    await closeFirst();
    writeFeed(process.env.NEWS_DIR, [item()]);
    const secret = 'news-auth-secret-1234567890abcdef';
    const authFile = join(process.env.NEWS_DIR, '..', 'auth-secret');
    writeFileSync(authFile, secret, { mode: 0o600 });
    process.env.WB_PASSWORD_FILE = authFile;
    // createApp 读取鉴权环境变量，因此重新创建服务。
    const server2 = createApp(join(process.env.NEWS_DIR, '..', 'data'));
    const port2 = await listen(server2);
    try {
      const base2 = `http://127.0.0.1:${port2}`;
      for (const [method, path] of [
        ['GET', '/api/news'],
        ['GET', '/api/news/status'],
        ['POST', '/api/news/refresh'],
        ['GET', '/api/news/image/test.jpg'],
        ['GET', '/news.js'],
        ['GET', '/news.css'],
      ]) {
        const response = await jsonRequest(base2, path, {
          method,
          headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
          body: method === 'POST' ? '{}' : undefined,
        });
        assert.equal(response.status, 401, method + ' ' + path);
        assert.equal(response.body.error.code, 'unauthorized');
      }
      const login = await fetch(base2 + '/api/login', {
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${port2}`,
          Origin: base2,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: secret }),
      });
      assert.equal(login.status, 200);
      const setCookie = login.headers.get('set-cookie') || '';
      const cookie = setCookie.split(';')[0];
      assert.match(cookie, /^wb_session=/);

      const news = await jsonRequest(base2, '/api/news', { headers: { Cookie: cookie } });
      assert.equal(news.status, 200);
      assert.equal(news.body.available, true);

      const crossOrigin = await postJson(base2, '/api/news/refresh', {}, {
        Origin: 'https://evil.example',
        Cookie: cookie,
      });
      assert.equal(crossOrigin.status, 403);

      const crossSite = await postJson(base2, '/api/news/refresh', {}, {
        'Sec-Fetch-Site': 'cross-site',
        Cookie: cookie,
      });
      assert.equal(crossSite.status, 403);

      const sameOrigin = await postJson(base2, '/api/news/refresh', {}, {
        Origin: base2,
        Cookie: cookie,
      });
      assert.equal(sameOrigin.status, 200);
    } finally {
      await close(server2);
    }
  });
});

test('feed validation, plain-text safety, image allowlist and offline fallback', async () => {
  await withApp(async ({ base, newsDir }) => {
    // 缺失 current.json 时给出清楚退路。
    const missing = await jsonRequest(base, '/api/news');
    assert.equal(missing.status, 200);
    assert.equal(missing.body.available, false);
    assert.deepEqual(missing.body.items, []);
    assert.ok(missing.body.errors.length >= 1);

    mkdirSync(join(newsDir, 'images'), { recursive: true });
    writeFileSync(join(newsDir, 'images', 'chip.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    writeFileSync(join(newsDir, 'secret.jpg'), 'root secret');
    writeFileSync(join(newsDir, 'current.json'), '{bad json');

    const invalidJson = await jsonRequest(base, '/api/news');
    assert.equal(invalidJson.status, 200);
    assert.equal(invalidJson.body.available, false);
    assert.deepEqual(invalidJson.body.items, []);

    writeFeed(newsDir, [
      item({
        id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        title: '<script>alert(1)</script>安全标题',
        url: 'javascript:alert(1)',
        body: '第一行\r\n第二行\u0000<script>evil()</script>',
        category: '科技与职业',
        channel: 'RSS',
        image: 'chip.jpg',
        heat: 250,
      }),
      item({
        id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
        title: '危险链接新闻',
        url: 'javascript:alert(2)',
        image: '../../current.json',
      }),
      item({ id: 'bad-id', title: '无效 id' }),
      item({ id: 'cccccccccccccccccccccccc', title: '无效分类', category: '不存在分类' }),
      item({ id: 'dddddddddddddddddddddddd', title: '无效渠道', channel: '未知渠道' }),
      item({ id: 'eeeeeeeeeeeeeeeeeeeeeeee', title: '非法图片', image: 'not-a.jpg/../x.jpg' }),
      item({
        id: 'ffffffffffffffffffffffff',
        title: '网络图片',
        url: 'ftp://example.test/file',
        image: 'missing.jpg',
        heat: 250,
        tags: ['a', 123, 'b'],
      }),
    ], { errors: ['某来源超时', { bad: true }, '另一来源失败'] });

    const list = await jsonRequest(base, '/api/news');
    assert.equal(list.status, 200);
    assert.equal(list.body.available, true);
    assert.deepEqual(list.body.errors, ['某来源超时', '另一来源失败']);
    const ids = list.body.items.map(entry => entry.id);
    assert.ok(ids.includes('aaaaaaaaaaaaaaaaaaaaaaaa'));
    assert.ok(!ids.includes('bad-id'));
    assert.ok(!ids.includes('cccccccccccccccccccccccc'));
    assert.ok(!ids.includes('dddddddddddddddddddddddd'));

    const safe = list.body.items.find(entry => entry.id === 'aaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(safe.title, '<script>alert(1)</script>安全标题');
    assert.equal(safe.url, '');
    assert.equal(safe.image, 'chip.jpg');
    assert.equal(safe.imageUrl, '/api/news/image/chip.jpg');
    assert.equal(safe.body.includes('\u0000'), false);
    assert.equal(safe.body.includes('\r'), false);
    assert.equal(safe.heat, 100);

    const unsafe = list.body.items.find(entry => entry.id === 'bbbbbbbbbbbbbbbbbbbbbbbb');
    assert.equal(unsafe.url, '');
    assert.equal(unsafe.image, null);
    assert.equal(unsafe.imageUrl, '');

    const network = list.body.items.find(entry => entry.id === 'eeeeeeeeeeeeeeeeeeeeeeee');
    assert.equal(network.image, null);
    const ftpItem = list.body.items.find(entry => entry.id === 'ffffffffffffffffffffffff');
    assert.equal(ftpItem.url, '');
    assert.deepEqual(ftpItem.tags, ['a', 'b']);

    const image = await fetch(base + '/api/news/image/chip.jpg');
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    const head = await fetch(base + '/api/news/image/chip.jpg', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    for (const bad of [
      '/api/news/image/../secret.jpg',
      '/api/news/image/%2e%2e%2fsecret.jpg',
      '/api/news/image/..%2Fsecret.jpg',
      '/api/news/image/secret.jpg',
      '/api/news/image/current.json',
      '/api/news/image/missing.jpg',
      '/api/news/image/chip.jpg%00.png',
      '/api/news/image/sub/chip.jpg',
      '/api/news/image/',
    ]) {
      const response = await fetch(base + bad);
      assert.ok([400, 404].includes(response.status), bad + ' => ' + response.status);
    }
    // 固定目录里的有效图片可以访问，但根目录的同名 jpg 不能越界读取。
    assert.equal(existsSync(join(newsDir, 'secret.jpg')), true);
  });
});

test('recommendation ranking, grouping, filters, search and lightweight status', async () => {
  await withApp(async ({ base, newsDir }) => {
    const updatedAt = new Date().toISOString();
    writeFeed(newsDir, [
      item({
        id: '100000000000000000000001',
        title: '突发：芯片出口新规发布',
        source: '媒体甲',
        url: 'https://example.test/a',
        category: '科技与职业',
        channel: '热榜',
        publishedAt: hoursAgo(1),
        heat: 96,
        summary: '突发摘要',
        tags: ['突发', '芯片'],
        body: '甲'.repeat(400),
      }),
      item({
        id: '100000000000000000000002',
        title: 'AI 编程工具更新',
        source: '媒体乙',
        url: 'https://example.test/b',
        category: '科技与职业',
        channel: 'RSS',
        publishedAt: hoursAgo(2),
        heat: 70,
        summary: '工具摘要',
        tags: ['AI'],
        body: '乙'.repeat(400),
      }),
      item({
        id: '100000000000000000000003',
        title: 'AI 编程工具更新！',
        source: '媒体丙',
        url: 'https://example.test/c',
        category: '科技与职业',
        channel: '搜索',
        publishedAt: hoursAgo(2.2),
        heat: 60,
        summary: '同事件另一家摘要',
        tags: ['AI'],
        body: '丙'.repeat(400),
      }),
      item({
        id: '100000000000000000000004',
        title: '秋季桌面效率工具整理',
        source: '效率周刊',
        url: 'https://example.test/d',
        category: '兴趣与生活',
        channel: 'RSS',
        publishedAt: hoursAgo(4),
        heat: 65,
        summary: '工具摘要',
        tags: ['效率', '工具'],
        body: '丁'.repeat(400),
      }),
      item({
        id: '100000000000000000000005',
        title: '全球气候会议召开',
        source: '国际媒体',
        url: 'https://example.test/e',
        category: '全球与社会',
        channel: 'RSS',
        publishedAt: hoursAgo(6),
        heat: 82,
        summary: '会议摘要',
        tags: ['气候'],
        body: '戊'.repeat(400),
      }),
      item({
        id: '100000000000000000000006',
        title: '财经市场深度观察',
        source: '财经媒体',
        url: 'https://example.test/f',
        category: '财经与商业',
        channel: 'RSS',
        publishedAt: hoursAgo(10),
        heat: 75,
        summary: '财经摘要',
        tags: ['财经'],
        body: '己'.repeat(400),
      }),
    ], { updatedAt, errors: ['聚合源维护中'] });

    const recommended = await jsonRequest(base, '/api/news');
    assert.equal(recommended.status, 200);
    assert.equal(recommended.body.updatedAt, updatedAt);
    assert.equal(typeof recommended.body.todayCount, 'number');
    assert.ok(recommended.body.todayCount >= 0);
    assert.deepEqual(recommended.body.errors, ['聚合源维护中']);
    const recItems = recommended.body.items;
    assert.equal(recItems[0].id, '100000000000000000000001', '重大突发应优先');
    const toolGroup = recItems.find(entry => entry.id === '100000000000000000000002' || entry.id === '100000000000000000000003');
    assert.ok(toolGroup);
    assert.equal(toolGroup.sources.length, 2, '同事件保留多家来源');
    assert.ok(toolGroup.sources.some(src => src.id === '100000000000000000000002'));
    assert.ok(toolGroup.sources.some(src => src.id === '100000000000000000000003'));
    assert.ok(recItems.some(entry => entry.category === '财经与商业'), '保留少量兴趣外优质内容');

    const latest = await jsonRequest(base, '/api/news?sort=latest');
    assert.equal(latest.status, 200);
    const latestTimes = latest.body.items.map(entry => Date.parse(entry.publishedAt));
    assert.deepEqual(latestTimes, latestTimes.slice().sort((a, b) => b - a));

    const hot = await jsonRequest(base, '/api/news?sort=hot');
    assert.equal(hot.status, 200);
    assert.equal(hot.body.items[0].id, '100000000000000000000001');

    const category = await jsonRequest(base, `/api/news?category=${encodeURIComponent('兴趣与生活')}`);
    assert.equal(category.status, 200);
    assert.deepEqual(category.body.items.map(entry => entry.category), ['兴趣与生活']);

    const search = await jsonRequest(base, `/api/news?q=${encodeURIComponent('效率')}`);
    assert.equal(search.status, 200);
    assert.equal(search.body.items.length, 1);
    assert.equal(search.body.items[0].id, '100000000000000000000004');

    const searchSource = await jsonRequest(base, `/api/news?q=${encodeURIComponent('财经媒体')}`);
    assert.equal(searchSource.status, 200);
    assert.equal(searchSource.body.items.length, 1);

    const invalidSort = await jsonRequest(base, '/api/news?sort=weird');
    assert.equal(invalidSort.status, 400);

    // 已读降权与稍后/收藏筛选
    await postJson(base, '/api/news/articles/100000000000000000000004/state', { read: true });
    const afterRead = await jsonRequest(base, '/api/news');
    const readPos = afterRead.body.items.findIndex(entry => entry.id === '100000000000000000000004');
    assert.ok(readPos > 0);

    await postJson(base, '/api/news/articles/100000000000000000000006/state', { favorite: true });
    await postJson(base, '/api/news/articles/100000000000000000000006/state', { later: true });
    const favorites = await jsonRequest(base, '/api/news?filter=favorite');
    assert.deepEqual(favorites.body.items.map(entry => entry.id), ['100000000000000000000006']);
    assert.equal(favorites.body.items[0].state.favorite, true);
    const later = await jsonRequest(base, '/api/news?filter=later');
    assert.deepEqual(later.body.items.map(entry => entry.id), ['100000000000000000000006']);

    const status = await jsonRequest(base, `/api/news/status?since=${encodeURIComponent(updatedAt)}`);
    assert.equal(status.status, 200);
    assert.equal(status.body.updatedAt, updatedAt);
    assert.equal(status.body.available, true);
    assert.equal(status.body.changed, false);
    assert.equal(status.body.errors[0], '聚合源维护中');
    assert.ok(status.body.refresh);
    assert.equal(status.body.refresh.canRefresh, true);
  });
});

test('manual refresh only writes a rate-limited request timestamp and never claims collection', async () => {
  await withApp(async ({ base, newsDir, close, reopen }) => {
    const updatedAt = hoursAgo(1);
    writeFeed(newsDir, [item()], { updatedAt });
    const first = await postJson(base, '/api/news/refresh', {});
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.requested, true);
    assert.match(first.body.requestedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(first.body.message, /请求/);
    assert.match(first.body.message, /独立/);
    const requestFile = join(newsDir, 'refresh.request');
    assert.equal(existsSync(requestFile), true);
    const requestPayload = JSON.parse(readFileSync(requestFile, 'utf8'));
    assert.equal(requestPayload.id, first.body.requestId);
    assert.equal(requestPayload.requestId, first.body.requestId);
    assert.equal(requestPayload.requestedAt, first.body.requestedAt);
    assert.equal(Number.isNaN(Date.parse(requestPayload.requestedAt)), false);
    assert.equal(first.body.updatedAt, updatedAt);

    const second = await postJson(base, '/api/news/refresh', {});
    assert.equal(second.status, 429);
    assert.equal(second.body.error.code, 'rate_limited');
    assert.equal(JSON.parse(readFileSync(requestFile, 'utf8')).id, requestPayload.id);

    const status = await jsonRequest(base, '/api/news/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.refresh.canRefresh, false);
    assert.equal(status.body.lastRefreshRequestedAt, requestPayload.requestedAt);
    assert.equal(status.body.refresh.requestId, requestPayload.id);
    assert.equal(status.body.refresh.pending, true);

    // 限频持久化，重启后仍不可立即重复请求。
    const next = await reopen();
    const afterRestart = await postJson(next.base, '/api/news/refresh', {});
    assert.equal(afterRestart.status, 429);
  });
});

test('article state is independent, validated, persisted and preserves old favorite body', async () => {
  await withApp(async ({ base, newsDir, reopen }) => {
    const oldItem = item({
      id: '200000000000000000000001',
      title: '旧收藏文章',
      body: '旧收藏的完整正文。\n第二段。',
      summary: '旧摘要',
    });
    writeFeed(newsDir, [oldItem]);
    await postJson(base, '/api/news/articles/200000000000000000000001/state', { favorite: false });

    // 通过业务 state 建立项目，验证只允许关联已有项目。
    const statePost = await postJson(base, '/api/state', {
      revision: 0,
      projects: [{ id: 'p1', name: '验收项目' }],
      tasks: [], notes: [], events: [], inbox: [], settings: {},
    });
    assert.equal(statePost.status, 200);

    const unknownProject = await postJson(base, '/api/news/articles/200000000000000000000001/state', {
      projectId: 'missing',
    });
    assert.equal(unknownProject.status, 400);

    const marked = await postJson(base, '/api/news/articles/200000000000000000000001/state', {
      favorite: true,
      later: true,
      read: true,
      progress: 42,
      notes: '我的个人批注',
      projectId: 'p1',
      addHighlight: { text: '旧收藏的完整正文', note: '重点' },
    });
    assert.equal(marked.status, 200);
    assert.equal(marked.body.state.favorite, true);
    assert.equal(marked.body.state.later, true);
    assert.equal(marked.body.state.read, true);
    assert.equal(marked.body.state.progress, 42);
    assert.equal(marked.body.state.notes, '我的个人批注');
    assert.equal(marked.body.state.projectId, 'p1');
    assert.equal(marked.body.state.highlights.length, 1);
    assert.equal(marked.body.state.highlights[0].text, '旧收藏的完整正文');
    assert.equal(marked.body.state.highlights[0].note, '重点');

    const rejectArchive = await postJson(base, '/api/news/articles/200000000000000000000001/state', {
      archived: true,
    });
    assert.equal(rejectArchive.status, 400);
    const detailNotArchived = await jsonRequest(base, '/api/news/articles/200000000000000000000001');
    assert.equal(detailNotArchived.body.article.state.archived, false);

    const badProgress = await postJson(base, '/api/news/articles/200000000000000000000001/state', {
      progress: 1000,
    });
    assert.equal(badProgress.status, 400);
    const badHighlight = await postJson(base, '/api/news/articles/200000000000000000000001/state', {
      addHighlight: { text: 'x'.repeat(3000) },
    });
    assert.equal(badHighlight.status, 400);

    const patch = await patchJson(base, '/api/news/articles/200000000000000000000001/state', {
      progress: 88,
      notes: '更新批注',
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.state.progress, 88);
    assert.equal(patch.body.state.notes, '更新批注');
    assert.equal(patch.body.state.favorite, true);

    const highlightId = marked.body.state.highlights[0].id;
    const removed = await postJson(base, '/api/news/articles/200000000000000000000001/state', {
      deleteHighlightId: highlightId,
      later: false,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.state.highlights.length, 0);
    assert.equal(removed.body.state.later, false);

    const beforeRestart = await jsonRequest(base, '/api/state');
    const next = await reopen();
    const afterRestart = await jsonRequest(next.base, '/api/news/articles/200000000000000000000001');
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.body.article.state.favorite, true);
    assert.equal(afterRestart.body.article.state.progress, 88);
    assert.equal(afterRestart.body.article.state.notes, '更新批注');
    assert.equal(afterRestart.body.article.state.projectId, 'p1');
    const afterState = await jsonRequest(next.base, '/api/state');
    assert.equal(afterState.body.revision, beforeRestart.body.revision);
    assert.deepEqual(afterState.body.projects, [{ id: 'p1', name: '验收项目' }]);

    // 外部源移除旧收藏后，仍保留旧收藏正文与列表入口。
    writeFeed(newsDir, [item({ id: '200000000000000000000099', title: '新文章' })]);
    const oldDetail = await jsonRequest(next.base, '/api/news/articles/200000000000000000000001');
    assert.equal(oldDetail.body.article.body, '旧收藏的完整正文。\n第二段。');
    assert.equal(oldDetail.body.article.state.favorite, true);
    const oldFavorites = await jsonRequest(next.base, '/api/news?filter=favorite');
    assert.ok(oldFavorites.body.items.some(entry => entry.id === '200000000000000000000001'));
    const currentList = await jsonRequest(next.base, '/api/news');
    assert.equal(currentList.body.items.some(entry => entry.id === '200000000000000000000001'), false);

    // 外部源保留 id 但去掉正文时，收藏旧正文不丢失。
    writeFeed(newsDir, [item({
      id: '200000000000000000000001',
      title: '旧收藏文章',
      body: '',
      summary: '',
    })]);
    const preserved = await jsonRequest(next.base, '/api/news/articles/200000000000000000000001');
    assert.equal(preserved.body.article.body, '旧收藏的完整正文。\n第二段。');
  });
});

test('Hermes enrichment fills missing summary/translation/tags, caches results and isolates per-article sessions', async () => {
  await withApp(async ({ base, newsDir, reopen }) => {
    process.env.HERMES_URL = 'http://hermes.test';
    process.env.HERMES_TOKEN = 'test-news-token-value-1234567890abcdef';
    const longEnglish = 'This is a long English article about chips and AI. '.repeat(3000);
    writeFeed(newsDir, [
      item({
        id: '300000000000000000000001',
        title: 'English Chip News',
        titleZh: '',
        summary: '',
        body: longEnglish,
        tags: [],
        source: 'Foreign Daily',
        category: '科技与职业',
        channel: 'RSS',
      }),
      item({
        id: '300000000000000000000002',
        title: '中文完整文章',
        titleZh: '中文完整文章',
        summary: '已有中文摘要',
        body: '这是中文正文，不需要翻译。',
        tags: ['中文'],
        category: '兴趣与生活',
        channel: 'RSS',
      }),
    ]);

    const requests = installHermesMock(requestEntry => {
      const system = requestEntry.body.messages
        .filter(message => message.role === 'system')
        .map(message => String(message.content || ''))
        .join('\n');
      if (system.includes('主题标签')) return '["人工智能","芯片"]';
      if (system.includes('只翻译标题')) return '英文芯片新闻';
      if (system.includes('将以下外文正文翻译成简体中文')) return '这是中文译文。\n\n第二段译文。';
      if (system.includes('清晰的中文概述')) return '## 一句话\n这是完整概述，说明新闻事件的核心结论与当前状态，方便快速了解重要变化。\n\n## 关键事实\n- 事实一：相关机构公布了新的安排与具体时间表。\n- 事实二：多家媒体确认了事件背景与涉及的主要参与方。\n- 事实三：公开资料给出了关键数字和下一步推进计划。\n- 事实四：后续进展仍需关注官方说明与来源更新。\n\n## 为什么值得看\n这一变化可能影响相关行业和读者的后续选择，同时带来政策或市场层面的连锁反应，建议结合原文核对时间、人物与数字，并持续关注后续官方更新。';
      if (system.includes('只输出中文摘要')) return '这是自动补齐的中文摘要。';
      if (system.includes('只输出中文深度分析')) return '深度分析：影响与机会。';
      if (system.includes('知识价值判断')) return '{"level":"high","reason":"具备长期参考价值"}';
      if (system.includes('围绕当前新闻文章')) return '助手针对本文的回答。';
      return '助手针对本文的回答。';
    });

    const detail = await jsonRequest(base, '/api/news/articles/300000000000000000000001');
    assert.equal(detail.status, 200);
    assert.equal(detail.body.article.id, '300000000000000000000001');
    assert.equal(detail.body.ai.summary, '这是自动补齐的中文摘要。');
    assert.match(detail.body.ai.overview, /## 一句话/);
    assert.match(detail.body.ai.overview, /## 关键事实/);
    const expectedSegments=Math.ceil(3000 / Math.floor(2100 / 'This is a long English article about chips and AI. '.length));
    assert.equal(detail.body.ai.translation,Array(expectedSegments).fill('这是中文译文。\n\n第二段译文。').join('\n\n'));
    assert.ok(requests.filter(r=>promptText(r).includes('新闻正文翻译助手')).length>=2,'the shorter final chunk must be translated too');
    assert.equal(detail.body.ai.titleZh, '英文芯片新闻');
    assert.deepEqual(detail.body.article.state.aiTags, ['人工智能', '芯片']);
    assert.ok(requests.length >= 4);

    for (const requestEntry of requests) {
      assert.equal(requestEntry.method, 'POST');
      assert.equal(requestEntry.url, 'http://hermes.test/v1/chat/completions');
      assert.equal(requestEntry.headers.Authorization, `Bearer ${process.env.HERMES_TOKEN}`);
      assert.match(requestEntry.headers['X-Hermes-Session-Key'], /^[0-9a-f]{64}$/);
      assert.equal(requestEntry.body.model, 'hermes-agent');
      assert.equal(requestEntry.body.stream, false);
      assert.equal('tools' in requestEntry.body, false);
      assert.ok(JSON.stringify(requestEntry.body).length < 40000, '发送正文应限长');
    }
    assert.equal(new Set(requests.map(r => r.headers['X-Hermes-Session-Key'])).size, requests.length, '不同用途会话隔离');
    assert.ok(requests.some(r => promptText(r).includes('[已截断]')));
    assert.equal(JSON.stringify(detail.body).includes(process.env.HERMES_TOKEN), false);
    assert.equal(JSON.stringify(detail.body).includes('hermes.test'), false);

    const countAfterFirst = requests.length;
    const cached = await jsonRequest(base, '/api/news/articles/300000000000000000000001');
    assert.equal(cached.status, 200);
    assert.equal(cached.body.ai.summary, '这是自动补齐的中文摘要。');
    assert.equal(cached.body.ai.translation, detail.body.ai.translation);
    assert.equal(requests.length, countAfterFirst, '缓存复用，不重复调用模型');

    // 中文完整文章仍生成完整概述，但不触发正文翻译。
    const chinese = await jsonRequest(base, '/api/news/articles/300000000000000000000002');
    assert.equal(chinese.status, 200);
    assert.equal(chinese.body.ai.summary, '已有中文摘要');
    assert.match(chinese.body.ai.overview, /## 一句话/);
    assert.equal(chinese.body.ai.translation, '');
    assert.equal(requests.length, countAfterFirst + 1);

    // 深度分析只在显式发起时执行，且结果缓存。
    assert.equal(requests.some(r => promptText(r).includes('深度分析')), false);
    const analysis = await postJson(base, '/api/news/articles/300000000000000000000001/analysis', {});
    assert.equal(analysis.status, 200);
    assert.equal(analysis.body.analysis, '深度分析：影响与机会。');
    const analysisCount = requests.length;
    assert.ok(requests.slice(analysisCount - 1).some(r => promptText(r).includes('深度分析')));
    const analysisCached = await postJson(base, '/api/news/articles/300000000000000000000001/analysis', {});
    assert.equal(analysisCached.status, 200);
    assert.equal(analysisCached.body.analysis, '深度分析：影响与机会。');
    assert.equal(requests.length, analysisCount);

    const value = await postJson(base, '/api/news/articles/300000000000000000000001/value', {});
    assert.equal(value.status, 200);
    assert.equal(value.body.value.level, 'high');
    assert.match(value.body.value.reason, /长期/);

    // 两个文章会话 key 不同，历史与回答均按文章隔离。
    const beforeChat = requests.length;
    const chatA = await postJson(base, '/api/news/articles/300000000000000000000001/chat', { message: '这篇文章的重点是什么？' });
    assert.equal(chatA.status, 200);
    assert.equal(chatA.body.reply, '助手针对本文的回答。');
    assert.equal(chatA.body.messages.length, 2);
    const chatRequestA = requests[beforeChat];
    assert.match(chatRequestA.headers['X-Hermes-Session-Key'], /^[0-9a-f]{64}$/);
    assert.ok(promptText(chatRequestA).includes('300000000000000000000001'));
    assert.ok(promptText(chatRequestA).includes('English Chip News'));

    const chatB = await postJson(base, '/api/news/articles/300000000000000000000002/chat', { message: '第二篇的问题' });
    assert.equal(chatB.status, 200);
    const chatRequestB = requests[requests.length - 1];
    assert.notEqual(chatRequestA.headers['X-Hermes-Session-Key'], chatRequestB.headers['X-Hermes-Session-Key']);
    assert.equal(chatA.body.reply, '助手针对本文的回答。');

    const historyA = await jsonRequest(base, '/api/news/articles/300000000000000000000001/chat');
    assert.equal(historyA.status, 200);
    assert.deepEqual(historyA.body.messages.map(m => m.role), ['user', 'assistant']);
    assert.equal(historyA.body.messages[0].content, '这篇文章的重点是什么？');
    const historyB = await jsonRequest(base, '/api/news/articles/300000000000000000000002/chat');
    assert.equal(historyB.body.messages.length, 2);
    assert.equal(historyB.body.messages[0].content, '第二篇的问题');

    const tooLong = await postJson(base, '/api/news/articles/300000000000000000000001/chat', {
      message: 'x'.repeat(20001),
    });
    assert.equal(tooLong.status, 400);
    const emptyMessage = await postJson(base, '/api/news/articles/300000000000000000000001/chat', { message: '   ' });
    assert.equal(emptyMessage.status, 400);

    // 重启后问答历史和缓存仍在；测试环境关闭鉴权要求时临时移除 Hermes 环境变量。
    const savedHermesUrl = process.env.HERMES_URL;
    const savedHermesToken = process.env.HERMES_TOKEN;
    delete process.env.HERMES_URL;
    delete process.env.HERMES_TOKEN;
    let next;
    try {
      next = await reopen();
    } finally {
      process.env.HERMES_URL = savedHermesUrl;
      process.env.HERMES_TOKEN = savedHermesToken;
    }
    const historyAfterRestart = await jsonRequest(next.base, '/api/news/articles/300000000000000000000001/chat');
    assert.equal(historyAfterRestart.status, 200);
    assert.equal(historyAfterRestart.body.messages.length, 2);
    const cachedAfterRestart = await jsonRequest(next.base, '/api/news/articles/300000000000000000000001');
    assert.equal(cachedAfterRestart.status, 200);
    assert.equal(cachedAfterRestart.body.ai.summary, '这是自动补齐的中文摘要。');
    assert.equal(requests.length, beforeChat + 2);
  });
});

test('Hermes unconfigured and upstream failures never fabricate replies or mutate state', async () => {
  await withApp(async ({ base, newsDir }) => {
    writeFeed(newsDir, [item({
      id: '400000000000000000000001',
      title: 'English only',
      titleZh: '',
      summary: '',
      body: 'Foreign body text without Chinese.',
      tags: [],
    })]);

    let hermesCalls = 0;
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://hermes.test')) {
        hermesCalls += 1;
        throw new Error('unexpected hermes fetch');
      }
      return originalFetch(url, init);
    };
    const noConfig = await jsonRequest(base, '/api/news/articles/400000000000000000000001');
    assert.equal(noConfig.status, 200);
    assert.equal(noConfig.body.configured, false);
    assert.equal(noConfig.body.ai.summary, '');
    assert.equal(noConfig.body.ai.translation, '');
    const noChat = await postJson(base, '/api/news/articles/400000000000000000000001/chat', { message: '你好' });
    assert.equal(noChat.status, 503);
    assert.equal(noChat.body.error.code, 'not_configured');
    const noChatHistory = await jsonRequest(base, '/api/news/articles/400000000000000000000001/chat');
    assert.equal(noChatHistory.status, 200);
    assert.deepEqual(noChatHistory.body.messages, []);
    const noAnalysis = await postJson(base, '/api/news/articles/400000000000000000000001/analysis', {});
    assert.equal(noAnalysis.status, 503);
    const noValue = await postJson(base, '/api/news/articles/400000000000000000000001/value', {});
    assert.equal(noValue.status, 503);
    assert.equal(hermesCalls, 0);

    process.env.HERMES_URL = 'http://hermes.test';
    process.env.HERMES_TOKEN = 'test-news-token-value-1234567890abcdef';
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://hermes.test')) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ error: { message: 'secret upstream detail' } }),
        };
      }
      return originalFetch(url, init);
    };
    const failedDetail = await jsonRequest(base, '/api/news/articles/400000000000000000000001');
    assert.equal(failedDetail.status, 200);
    assert.equal(failedDetail.body.ai.summary, '');
    assert.equal(failedDetail.body.ai.translation, '');
    assert.ok(failedDetail.body.aiWarnings.length >= 1);
    assert.equal(JSON.stringify(failedDetail.body).includes('secret upstream detail'), false);
    assert.equal(JSON.stringify(failedDetail.body).includes(process.env.HERMES_TOKEN), false);

    const failedChat = await postJson(base, '/api/news/articles/400000000000000000000001/chat', { message: '会失败的问题' });
    assert.equal(failedChat.status, 502);
    assert.equal(failedChat.body.error.code, 'upstream_error');
    assert.equal(JSON.stringify(failedChat.body).includes('secret upstream detail'), false);
    const failedHistory = await jsonRequest(base, '/api/news/articles/400000000000000000000001/chat');
    assert.deepEqual(failedHistory.body.messages, []);
    const failedAnalysis = await postJson(base, '/api/news/articles/400000000000000000000001/analysis', {});
    assert.equal(failedAnalysis.status, 502);
    const failedValue = await postJson(base, '/api/news/articles/400000000000000000000001/value', {});
    assert.equal(failedValue.status, 502);

    // 空回复同样不得伪造。
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://hermes.test')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: '   ' } }] }),
        };
      }
      return originalFetch(url, init);
    };
    const emptyReply = await postJson(base, '/api/news/articles/400000000000000000000001/chat', { message: '空回复' });
    assert.equal(emptyReply.status, 502);
    assert.equal(emptyReply.body.error.code, 'upstream_error');
  });
});

test('vault draft requires explicit confirmation and writes only isolated trial-vault Markdown with backlinks', async () => {
  await withApp(async ({ base, dataDir, newsDir }) => {
    writeFeed(newsDir, [
      item({
        id: '500000000000000000000001',
        title: '第一篇知识文章',
        source: '测试来源',
        url: 'https://example.test/knowledge/1',
        summary: '第一篇摘要',
        body: '第一篇正文，含 --- 和 [[链接]] 字样。',
        tags: ['人工智能', '芯片'],
      }),
      item({
        id: '500000000000000000000002',
        title: '第二篇知识文章',
        source: '另一来源',
        url: 'https://example.test/knowledge/2',
        summary: '第二篇摘要',
        body: '第二篇正文。',
        tags: ['人工智能', '效率'],
      }),
    ]);
    await postJson(base, '/api/state', {
      revision: 0,
      projects: [{ id: 'p1', name: '验收项目' }],
      tasks: [], notes: [], events: [], inbox: [], settings: {},
    });
    await postJson(base, '/api/news/articles/500000000000000000000001/state', {
      favorite: true,
      notes: '值得归档',
      addHighlight: { text: '第一篇正文', note: '摘录批注' },
      projectId: 'p1',
    });

    const draft = await jsonRequest(base, '/api/news/articles/500000000000000000000001/vault/draft');
    assert.equal(draft.status, 200);
    assert.equal(draft.body.articleId, '500000000000000000000001');
    assert.equal(draft.body.vault, 'trial-vault');
    assert.match(draft.body.notice, /不会直接改动正式 Obsidian 库/);
    assert.match(draft.body.notice, /正式 Obsidian/);
    assert.match(draft.body.draft, /第一篇知识文章/);
    assert.match(draft.body.draft, /https:\/\/example\.test\/knowledge\/1/);
    assert.match(draft.body.draft, /值得归档/);
    assert.match(draft.body.draft, /第一篇正文/);
    assert.match(draft.body.draft, /验收项目/);
    assert.match(draft.body.draft, /\[\[topics\//);
    assert.equal(draft.body.projects.some(p => p.id === 'p1' && p.name === '验收项目'), true);
    assert.equal(existsSync(join(dataDir, 'trial-vault')), false, '生成草稿不落盘');

    const unconfirmed = await postJson(base, '/api/news/articles/500000000000000000000001/vault/confirm', {
      draft: draft.body.draft,
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.body.error.code, 'confirmation_required');
    assert.equal(existsSync(join(dataDir, 'trial-vault')), false);

    const falseConfirm = await postJson(base, '/api/news/articles/500000000000000000000001/vault/confirm', {
      confirmed: false,
    });
    assert.equal(falseConfirm.status, 400);
    assert.equal(existsSync(join(dataDir, 'trial-vault')), false);

    const invalidProject = await postJson(base, '/api/news/articles/500000000000000000000001/vault/confirm', {
      confirmed: true,
      projectId: 'missing',
    });
    assert.equal(invalidProject.status, 400);
    assert.equal(existsSync(join(dataDir, 'trial-vault')), false);

    const confirmed = await postJson(base, '/api/news/articles/500000000000000000000001/vault/confirm', {
      confirmed: true,
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.archived, true);
    assert.equal(confirmed.body.label, '已存草稿');
    assert.match(confirmed.body.notice, /不会直接改动正式 Obsidian 库/);
    assert.match(confirmed.body.notice, /正式 Obsidian/);
    assert.equal(confirmed.body.state.archived, true);
    assert.equal(confirmed.body.state.vaultPath, `articles/500000000000000000000001.md`);

    const vaultRoot = join(dataDir, 'trial-vault');
    const articleFile = join(vaultRoot, 'articles', '500000000000000000000001.md');
    assert.equal(existsSync(articleFile), true);
    const articleMarkdown = readFileSync(articleFile, 'utf8');
    assert.match(articleMarkdown, /第一篇知识文章/);
    assert.match(articleMarkdown, /https:\/\/example\.test\/knowledge\/1/);
    assert.match(articleMarkdown, /\[\[topics\/topic-[0-9a-f]+/);
    assert.match(articleMarkdown, /不会直接改动正式 Obsidian 库/);
    assert.equal(articleMarkdown.includes('\u0000'), false);

    assert.ok(Array.isArray(confirmed.body.topics) && confirmed.body.topics.length >= 2);
    for (const topic of confirmed.body.topics) {
      const topicPath = join(vaultRoot, topic.path);
      assert.equal(existsSync(topicPath), true, topic.path);
      const content = readFileSync(topicPath, 'utf8');
      assert.match(content, /\[\[articles\/500000000000000000000001/);
      assert.ok(topic.tag);
      assert.ok(topicPath.startsWith(vaultRoot));
    }

    const detail = await jsonRequest(base, '/api/news/articles/500000000000000000000001');
    assert.equal(detail.body.article.state.archived, true);
    assert.match(detail.body.article.state.vaultPath, /^articles\//);
    const archivedList = await jsonRequest(base, '/api/news?filter=archived');
    assert.ok(archivedList.body.items.some(entry => entry.id === '500000000000000000000001'));

    // 第二篇同一主题归档时，主题索引保留双向链接且不覆盖已有链接。
    const draft2 = await jsonRequest(base, '/api/news/articles/500000000000000000000002/vault/draft');
    assert.equal(draft2.status, 200);
    const confirmed2 = await postJson(base, '/api/news/articles/500000000000000000000002/vault/confirm', {
      confirmed: true,
      draft: draft2.body.draft,
    });
    assert.equal(confirmed2.status, 200);
    const sharedTopic = confirmed2.body.topics.find(topic => topic.tag === '人工智能');
    assert.ok(sharedTopic);
    const sharedContent = readFileSync(join(vaultRoot, sharedTopic.path), 'utf8');
    assert.match(sharedContent, /\[\[articles\/500000000000000000000001/);
    assert.match(sharedContent, /\[\[articles\/500000000000000000000002/);

    // 重复确认幂等，链接不重复。
    const again = await postJson(base, '/api/news/articles/500000000000000000000001/vault/confirm', {
      confirmed: true,
    });
    assert.equal(again.status, 200);
    const sharedAgain = readFileSync(join(vaultRoot, sharedTopic.path), 'utf8');
    assert.equal((sharedAgain.match(/\[\[articles\/500000000000000000000001/g) || []).length, 1);

    // 写入只发生在 DATA_DIR/trial-vault 内，不会出现其它文章目录。
    const articleFiles = readdirSync(join(vaultRoot, 'articles')).sort();
    assert.deepEqual(articleFiles, [
      '500000000000000000000001.md',
      '500000000000000000000002.md',
    ]);
    assert.throws(() => statSync(join(dataDir, 'articles')));
  });
});

test('public news page keeps V2 shell, Chinese controls, responsive two-column cards and safe assets', async () => {
  await withApp(async ({ base, newsDir }) => {
    writeFeed(newsDir, [item()]);
    const index = await jsonRequest(base, '/');
    assert.equal(index.status, 200);
    assert.match(index.body, /data-view="news"/);
    assert.match(index.body, /新闻/);
    assert.match(index.body, /\/news\.css/);
    assert.match(index.body, /\/news\.js/);
    assert.match(index.body, /id="assistant"/);
    assert.match(index.body, /AI 助手|Hermes 助手/);

    const css = await jsonRequest(base, '/news.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
    assert.match(css.body, /\.news-grid/);
    assert.match(css.body, /repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(css.body, /@media[^{]*max-width:\s*7\d\dpx/);
    assert.match(css.body, /grid-template-columns:\s*(?:minmax\(0,\s*1fr\)|1fr)/);
    assert.match(css.body, /\.news-article-body[^{]*\{[^}]*line-height:\s*1\.8/s);
    assert.match(css.body, /\.news-modal[^{]*\{[^}]*overflow-y:\s*auto/s);
    assert.match(css.body, /\.news-modal[^{]*\{[^}]*max-height/s);
    assert.match(css.body, /overflow-wrap:\s*anywhere|word-break:\s*break-word/);

    const js = await jsonRequest(base, '/news.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    for (const label of [
      '推荐', '最新', '热门', '搜索', '稍后阅读', '已收藏', '已入知识库',
      '手动刷新', '今日新增', '最近更新', '返回新闻列表', '查看原文',
      '收藏', '已存草稿', '工作台本地笔记草稿目录', '不会直接改动正式 Obsidian 库',
      '查看已存草稿', '查看或更新草稿', '确认存入', '已存入本地草稿目录',
      '存入知识库草稿', '关联项目', '原文导语',
      '围绕本文提问', 'AI 概述', '整理中', '未生成', '重新生成', '生成概述', '生成中…',
      '正在为你整理这篇文章的要点，稍候片刻会自动显示。',
      '暂时没能整理出完整要点，你可以点右上角“重新生成”，或直接看原文。',
      '暂时还没有 AI 概述，你可以点右上角“生成概述”，或直接查看原文。',
      '以上内容由 AI 根据已抓取资料整理，关键信息请以原文为准。',
      '已开始拉取最新资讯，有新内容时会自动提示。',
      '已是最新内容，暂时没有新增资讯。',
      '新闻详情', '助手暂时不可用', '评估知识价值',
    ]) {
      assert.ok(js.body.includes(label), 'news.js should include ' + label);
    }
    for (const removed of ['桌面版', '桌面阅读版', '暂代预览', '已优先排期', '暂未达标', '体验版项目']) {
      assert.equal(js.body.includes(removed), false, 'news.js should not include ' + removed);
    }
    assert.match(js.body, /function escapeHtml/);
    assert.match(js.body, /https\?:/);
    assert.match(js.body, /#news/);

    const appJs = await jsonRequest(base, '/app.js');
    assert.equal(appJs.status, 200);
    assert.match(appJs.body, /news:\s*\['新闻'/);
    assert.match(appJs.body, /#news/);
    assert.match(appJs.body, /wbNews/);
  });
});
