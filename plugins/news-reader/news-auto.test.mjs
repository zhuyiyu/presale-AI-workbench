import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AUTO_OVERVIEW_BATCH_SIZE,
  AUTO_OVERVIEW_DAILY_LIMIT,
  AUTO_OVERVIEW_REASONING,
  autoOverviewSlot,
  beijingDateKey,
  createNewsService,
  isAutoOverviewWindow,
} from './news.mjs';
import { createAiSettings } from '../../app/ai-settings.mjs';

const HOUR = 3600 * 1000;
const BEIJING_10 = Date.parse('2026-12-23T10:00:00+08:00');
const BEIJING_11 = Date.parse('2026-12-23T11:00:00+08:00');
const BEIJING_0300 = Date.parse('2026-12-23T03:00:00+08:00');

function makeId(value) {
  return value.toString(16).padStart(24, '0');
}

function longOverview(marker) {
  return [
    '## 一句话',
    `${marker}的核心结论已经公布，当前状态保持稳定，方便读者快速了解事件全貌与后续方向。`,
    '',
    '## 关键事实',
    `- 事实一：${marker}相关机构在今日公布了最新安排和明确时间表。`,
    '- 事实二：多家媒体确认了事件背景以及涉及的主要参与方。',
    '- 事实三：公开资料给出了关键数字、执行范围和下一步推进计划。',
    '- 事实四：后续进展仍需关注官方说明与来源持续更新。',
    '',
    '## 为什么值得看',
    '这一变化可能影响相关行业和读者的后续选择，同时带来政策或市场层面的连锁反应，建议结合原文核对时间、人物与数字，并持续关注官方渠道的进一步说明。',
  ].join('\n');
}

function newsItem(id, overrides = {}) {
  return {
    id: makeId(id),
    title: `测试新闻${id}`,
    source: '测试来源',
    url: `https://example.test/news/${id}`,
    category: '科技与职业',
    channel: 'RSS',
    publishedAt: new Date(BEIJING_10 - HOUR).toISOString(),
    excerpt: '这是一段测试导语。',
    body: `这是第 ${id} 篇新闻的中文正文。`,
    image: null,
    heat: 50,
    titleZh: '',
    summary: '已有摘要',
    tags: ['测试'],
    ...overrides,
  };
}

function writeFeed(newsDir, items) {
  mkdirSync(newsDir, { recursive: true });
  writeFileSync(join(newsDir, 'current.json'), JSON.stringify({
    updatedAt: new Date().toISOString(),
    errors: [],
    items,
  }));
}

function makeResponse() {
  return {
    statusCode: null,
    headers: {},
    body: '',
    writableEnded: false,
    headersSent: false,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(headers)) {
        this.headers[String(name).toLowerCase()] = value;
      }
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.writableEnded = true;
    },
  };
}

async function callNews(service, method, path, body = null) {
  const url = new URL(path, 'http://localhost');
  const request = { method, url: path, headers: {} };
  const response = makeResponse();
  await service.handle(request, response, url, body, method === 'HEAD');
  return {
    status: response.statusCode,
    json: response.body ? JSON.parse(response.body) : null,
  };
}

function parseBatchRequest(entry) {
  const system = entry.body.messages
    .filter(message => message.role === 'system')
    .map(message => String(message.content || ''))
    .join('\n');
  const user = entry.body.messages.find(message => message.role === 'user');
  let payload = {};
  try { payload = JSON.parse(String(user && user.content ? user.content : '{}')); } catch { payload = {}; }
  return { system, articles: Array.isArray(payload.articles) ? payload.articles : [] };
}

function makeContext() {
  const root = mkdtempSync(join(tmpdir(), 'work-news-auto-'));
  const dataDir = join(root, 'data');
  const newsDir = join(root, 'news');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(newsDir, { recursive: true });
  const dbPath = join(dataDir, 'workdashboard.sqlite');
  const db = new DatabaseSync(dbPath);
  return {
    root,
    dataDir,
    newsDir,
    dbPath,
    db,
    env: {
      NEWS_DIR: newsDir,
      HERMES_URL: 'http://hermes.test',
      HERMES_TOKEN: 'test-token',
    },
    reopenDb() {
      this.db.close();
      this.db = new DatabaseSync(this.dbPath);
      return this.db;
    },
    cleanup() {
      try { this.db.close(); } catch { /* ignore */ }
      rmSync(this.root, { recursive: true, force: true });
    },
  };
}

test('beijing auto-overview window and batch constants', () => {
  assert.equal(AUTO_OVERVIEW_DAILY_LIMIT, 100);
  assert.equal(AUTO_OVERVIEW_BATCH_SIZE, 5);
  assert.equal(AUTO_OVERVIEW_REASONING, 'none');
  assert.equal(beijingDateKey(Date.parse('2026-12-22T16:00:00Z')), '2026-12-23');
  assert.equal(autoOverviewSlot(BEIJING_10), '2026-12-23-10');
  assert.equal(isAutoOverviewWindow(Date.parse('2026-12-23T16:59:59+08:00')), true);
  assert.equal(isAutoOverviewWindow(Date.parse('2026-12-23T17:00:00+08:00')), false);
  assert.equal(isAutoOverviewWindow(BEIJING_0300), false);
});

test('auto worker sends true 5-article batches with reasoning none and zero model calls on empty queue', async () => {
  const ctx = makeContext();
  try {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
      const entry = {
        url: String(url),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      };
      requests.push(entry);
      const { articles } = parseBatchRequest(entry);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              role: 'assistant',
              content: JSON.stringify({
                // Reverse order to prove per-ID matching, not positional assignment.
                overviews: articles.slice().reverse().map(article => ({
                  id: article.id,
                  overview: longOverview(`ID${article.id}`),
                })),
              }),
            },
          }],
        }),
      };
    };
    const service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env: ctx.env,
      fetchImpl,
      now: () => BEIJING_10,
    });
    writeFeed(ctx.newsDir, []);
    const empty = await service.processOverviewJobs({ limit: 100 });
    assert.equal(empty.processed, 0);
    assert.equal(empty.generated, 0);
    assert.equal(requests.length, 0, 'empty queue must not call the model');

    writeFeed(ctx.newsDir, Array.from({ length: 12 }, (_, index) => newsItem(100 + index)));
    const stats = await service.processOverviewJobs({ limit: 100 });
    assert.equal(stats.generated, 12);
    assert.equal(stats.failed, 0);
    assert.equal(stats.dailyUsed, 12);
    assert.equal(requests.length, 3, '12 articles = 5 + 5 + 2 requests');
    assert.deepEqual(
      requests.map(entry => parseBatchRequest(entry).articles.length),
      [5, 5, 2],
    );
    for (const entry of requests) {
      assert.equal(entry.url, 'http://hermes.test/v1/chat/completions');
      assert.equal(entry.body.model, 'hermes-agent');
      assert.equal(entry.body.wb_reasoning, 'none');
      const { system } = parseBatchRequest(entry);
      assert.match(system, /生成清晰的中文概述/);
      assert.match(system, /总字数严格控制在 260-420 个中文字符内/);
      assert.match(system, /## 一句话/);
      assert.match(system, /## 关键事实/);
      assert.match(system, /## 为什么值得看/);
      assert.match(system, /JSON/);
    }
    const rows = ctx.db.prepare("SELECT article_id, content FROM news_ai_cache WHERE kind='overview' AND status='ready'").all();
    assert.equal(rows.length, 12);
    for (const row of rows) {
      assert.ok(row.content.includes(`ID${row.article_id}`), 'each overview must bind to its own article ID');
    }
    assert.equal(service.getAutoQuota().used, 12);
  } finally {
    ctx.cleanup();
  }
});

test('auto overview priority favors heat, freshness and user attention', async () => {
  const ctx = makeContext();
  try {
    const items = [
      newsItem(201, { heat: 90 }), // A: 65
      newsItem(202, { heat: 60, publishedAt: new Date(BEIJING_10 - 12 * HOUR).toISOString() }), // B: 42
      newsItem(203, { heat: 10, publishedAt: new Date(BEIJING_10 - 72 * HOUR).toISOString() }), // C: 5
      newsItem(204, { heat: 50 }), // D: 79 with favorite
      newsItem(205, { heat: 95 }), // E: 67
      newsItem(206, { heat: 50 }), // F: 39 when read
    ];
    writeFeed(ctx.newsDir, items);
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
      const entry = { url: String(url), body: JSON.parse(init.body) };
      requests.push(entry);
      const { articles } = parseBatchRequest(entry);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              role: 'assistant',
              content: JSON.stringify({
                overviews: articles.map(article => ({ id: article.id, overview: longOverview(article.id) })),
              }),
            },
          }],
        }),
      };
    };
    const service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env: ctx.env,
      fetchImpl,
      now: () => BEIJING_10,
    });
    await service.syncFeed();
    const favorite = await callNews(service, 'POST', `/api/news/articles/${makeId(204)}/state`, { favorite: true });
    assert.equal(favorite.status, 200);
    const read = await callNews(service, 'POST', `/api/news/articles/${makeId(206)}/state`, { read: true });
    assert.equal(read.status, 200);
    await service.processOverviewJobs({ limit: 100 });
    assert.equal(requests.length, 2);
    const firstIds = parseBatchRequest(requests[0]).articles.map(article => article.id);
    assert.deepEqual(firstIds, [204, 205, 201, 202, 206].map(makeId));
  } finally {
    ctx.cleanup();
  }
});

test('daily 100 limit persists across restart, excess goes on-demand, next Beijing day resets and manual generation stays unlimited', async () => {
  const ctx = makeContext();
  try {
    let nowMs = BEIJING_10;
    let requestCount = 0;
    const fetchImpl = async (url, init = {}) => {
      requestCount += 1;
      const entry = { url: String(url), body: JSON.parse(init.body) };
      const system = entry.body.messages.map(message => String(message.content || '')).join('\n');
      if (system.includes('深度分析')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { role: 'assistant', content: '深度分析：影响与机会。' } }] }),
        };
      }
      const { articles } = parseBatchRequest(entry);
      const overviews = articles.map(article => ({
        id: article.id,
        overview: longOverview(article.id),
      }));
      const content = system.includes('批量任务')
        ? JSON.stringify({ overviews })
        : longOverview('MANUAL');
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { role: 'assistant', content } }] }),
      };
    };
    const env = { ...ctx.env, HERMES_URL: 'http://hermes.test', HERMES_TOKEN: 'test-token' };
    let service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env,
      fetchImpl,
      now: () => nowMs,
    });
    writeFeed(ctx.newsDir, Array.from({ length: 101 }, (_, index) => newsItem(300 + index)));
    const run = await service.processOverviewJobs({ limit: 100 });
    assert.equal(run.generated, 100);
    assert.equal(run.onDemand, 1);
    assert.equal(run.stopReason, 'daily_limit');
    assert.equal(requestCount, 20, '100 articles = 20 requests of 5');
    assert.equal(service.getWorkerStats().queue.done, 100);
    assert.equal(service.getWorkerStats().queue.on_demand, 1);
    assert.equal(service.getAutoQuota().used, 100);
    assert.equal(service.getAutoQuota().day, '2026-12-23');

    // Recreate service from the same SQLite file: quota and on-demand state survive restart.
    ctx.reopenDb();
    service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env,
      fetchImpl,
      now: () => nowMs,
    });
    nowMs = BEIJING_11;
    writeFeed(ctx.newsDir, [newsItem(500)]);
    const sameDay = await service.processOverviewJobs({ limit: 100 });
    assert.equal(sameDay.generated, 0);
    assert.equal(sameDay.stopReason, 'daily_limit');
    assert.equal(requestCount, 20);
    assert.equal(service.getWorkerStats().queue.on_demand, 2);
    assert.equal(ctx.db.prepare("SELECT status FROM news_jobs WHERE article_id = ?").get(makeId(500)).status, 'on_demand');

    // Manual generation is still available immediately (all day, no auto quota), and deep analysis is unlimited.
    const manualArticle = newsItem(500);
    const manual = await service.generateOverviewForArticle(manualArticle, { force: true });
    assert.equal(manual.cached, false);
    assert.match(manual.overview, /MANUAL/);
    assert.equal(requestCount, 21);
    assert.equal(service.getAutoQuota().used, 100);
    const analysis = await callNews(service, 'POST', `/api/news/articles/${makeId(500)}/analysis`, {});
    assert.equal(analysis.status, 200);
    assert.equal(analysis.json.analysis, '深度分析：影响与机会。');
    assert.equal(requestCount, 22);

    // Next Beijing day resets the quota; previously excess articles remain on-demand, new ones auto-process.
    nowMs = Date.parse('2026-12-24T10:00:00+08:00');
    writeFeed(ctx.newsDir, [newsItem(600)]);
    const nextDay = await service.processOverviewJobs({ limit: 100 });
    assert.equal(nextDay.generated, 1);
    assert.equal(nextDay.dailyUsed, 1);
    assert.equal(requestCount, 23);
    const statuses = ctx.db.prepare("SELECT status, COUNT(*) AS n FROM news_jobs GROUP BY status").all();
    const byStatus = Object.fromEntries(statuses.map(row => [row.status, Number(row.n)]));
    assert.equal(byStatus.on_demand, 1);
    assert.equal(byStatus.done, 102);
  } finally {
    ctx.cleanup();
  }
});

test('batch validation binds by ID, preserves quality, and retries only failed items with a bounded limit', async () => {
  const ctx = makeContext();
  try {
    const items = Array.from({ length: 5 }, (_, index) => newsItem(700 + index));
    writeFeed(ctx.newsDir, items);
    const requests = [];
    const failedId = makeId(703);
    const fetchImpl = async (url, init = {}) => {
      const entry = { url: String(url), body: JSON.parse(init.body) };
      requests.push(entry);
      const { articles } = parseBatchRequest(entry);
      const overviews = [];
      for (const article of articles) {
        if (article.id === failedId) {
          // First attempt is structurally invalid; retry returns a valid overview.
          overviews.push({
            id: article.id,
            overview: requests.length === 1 ? '太短，不合格。' : longOverview(`RETRY${article.id}`),
          });
        } else {
          overviews.push({ id: article.id, overview: longOverview(`OK${article.id}`) });
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ overviews }) } }] }),
      };
    };
    const service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env: ctx.env,
      fetchImpl,
      now: () => BEIJING_10,
    });
    const stats = await service.processOverviewJobs({ limit: 100 });
    assert.equal(stats.generated, 5);
    assert.equal(stats.failed, 0);
    assert.equal(requests.length, 2, 'one 5-article request + one retry for only the failed item');
    assert.equal(parseBatchRequest(requests[0]).articles.length, 5);
    const retryArticles = parseBatchRequest(requests[1]).articles;
    assert.deepEqual(retryArticles.map(article => article.id), [failedId]);
    for (const item of items) {
      const row = ctx.db.prepare("SELECT content FROM news_ai_cache WHERE article_id=? AND kind='overview'").get(item.id);
      const marker = item.id === failedId ? `RETRY${item.id}` : `OK${item.id}`;
      assert.ok(row.content.includes(marker), 'overview must be validated and saved by exact ID');
    }
    // Prompt keeps original overview quality constraints on retry too.
    assert.match(parseBatchRequest(requests[1]).system, /260-420/);
    assert.match(parseBatchRequest(requests[1]).system, /只针对本次输入中列出的文章/);
  } finally {
    ctx.cleanup();
  }
});

test('repeatedly invalid article retries are finite and never re-request successful IDs', async () => {
  const ctx = makeContext();
  try {
    const items = [newsItem(800), newsItem(801)];
    const badId = makeId(801);
    writeFeed(ctx.newsDir, items);
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
      const entry = { url: String(url), body: JSON.parse(init.body) };
      requests.push(entry);
      const { articles } = parseBatchRequest(entry);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              role: 'assistant',
              content: JSON.stringify({
                overviews: articles.map(article => ({
                  id: article.id,
                  overview: article.id === badId ? '仍然不合格' : longOverview(`GOOD${article.id}`),
                })),
              }),
            },
          }],
        }),
      };
    };
    let nowMs = BEIJING_10;
    const service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env: ctx.env,
      fetchImpl,
      now: () => nowMs,
    });
    const first = await service.processOverviewJobs({ limit: 100, maxAttempts: 3 });
    assert.equal(first.generated, 1);
    assert.equal(first.retried, 1);
    assert.equal(first.failed, 0);
    assert.equal(requests.length, 2, 'initial 2-article batch + single failed-item retry');
    assert.deepEqual(parseBatchRequest(requests[1]).articles.map(article => article.id), [badId]);
    let badJob = ctx.db.prepare("SELECT status, attempts FROM news_jobs WHERE article_id=?").get(badId);
    assert.equal(badJob.status, 'queued');
    assert.equal(Number(badJob.attempts), 2);

    nowMs += 121_000;
    const second = await service.processOverviewJobs({ limit: 100, maxAttempts: 3 });
    assert.equal(second.generated, 0);
    assert.equal(second.failed, 1);
    assert.equal(requests.length, 3, 'third and final attempt only for failed article');
    assert.equal(parseBatchRequest(requests[2]).articles.length, 1);
    assert.equal(parseBatchRequest(requests[2]).articles[0].id, badId);
    badJob = ctx.db.prepare("SELECT status, attempts FROM news_jobs WHERE article_id=?").get(badId);
    assert.equal(badJob.status, 'failed');
    assert.equal(Number(badJob.attempts), 3);
    const goodCache = ctx.db.prepare("SELECT content FROM news_ai_cache WHERE article_id=? AND kind='overview'").get(makeId(800));
    assert.ok(goodCache.content.includes(`GOOD${makeId(800)}`));
  } finally {
    ctx.cleanup();
  }
});

test('outside window does not call model, hourly slot runs once, and manual overview/analysis remain available all day', async () => {
  const ctx = makeContext();
  try {
    let nowMs = BEIJING_0300;
    const requests = [];
    const settingsDb = new DatabaseSync(':memory:');
    const aiSettings = createAiSettings({ db: settingsDb, env: {} });
    const fetchImpl = async (url, init = {}) => {
      const entry = { url: String(url), body: JSON.parse(init.body) };
      requests.push(entry);
      const system = entry.body.messages.map(message => String(message.content || '')).join('\n');
      let content = longOverview('manual');
      if (system.includes('批量任务')) {
        const { articles } = parseBatchRequest(entry);
        content = JSON.stringify({
          overviews: articles.map(article => ({ id: article.id, overview: longOverview(article.id) })),
        });
      } else if (system.includes('深度分析')) {
        content = '深度分析：全天真可用。';
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { role: 'assistant', content } }] }),
      };
    };
    const service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env: ctx.env,
      fetchImpl,
      aiSettings,
      now: () => nowMs,
    });
    writeFeed(ctx.newsDir, [newsItem(900)]);
    const early = await service.processOverviewJobs({ limit: 100 });
    assert.equal(early.generated, 0);
    assert.equal(early.stopReason, 'outside_window');
    assert.equal(requests.length, 0);

    const article = newsItem(900);
    const manual = await service.generateOverviewForArticle(article, { force: true });
    assert.equal(manual.cached, false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.wb_reasoning, 'low', 'manual generation keeps configured news reasoning');
    const analysis = await callNews(service, 'POST', `/api/news/articles/${makeId(900)}/analysis`, {});
    assert.equal(analysis.status, 200);
    assert.equal(analysis.json.analysis, '深度分析：全天真可用。');
    assert.equal(requests.length, 2);
    assert.equal(requests[1].body.wb_reasoning, 'low');

    // Hourly auto slot: process once at 10, skip another run in the same hour, run again at 11.
    nowMs = BEIJING_10;
    writeFeed(ctx.newsDir, [newsItem(901)]);
    ctx.db.prepare("DELETE FROM news_jobs WHERE article_id=?").run(makeId(900));
    const firstTick = await service.runAutoOverviewTick({ now: nowMs });
    assert.equal(firstTick.generated, 1);
    assert.equal(requests.at(-1).body.wb_reasoning, 'none', 'auto batch forces reasoning off even with news settings');
    const before = requests.length;
    writeFeed(ctx.newsDir, [newsItem(901), newsItem(902)]);
    const sameSlot = await service.runAutoOverviewTick({ now: nowMs });
    assert.equal(sameSlot, null);
    assert.equal(requests.length, before);
    nowMs = BEIJING_11;
    const nextSlot = await service.runAutoOverviewTick({ now: nowMs });
    assert.equal(nextSlot.generated, 1);
    assert.equal(requests.length, before + 1);
    settingsDb.close();
  } finally {
    ctx.cleanup();
  }
});
