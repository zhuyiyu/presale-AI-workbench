import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_CHAT_MODEL,
  DEFAULT_NEWS_MODEL,
  DEFAULT_NEWS_REASONING,
  REASONING_LEVELS,
  MODEL_ID_RE,
  createAiSettings,
} from './ai-settings.mjs';
import { createRelay, getRelayCatalog } from './relay.mjs';
import { createNewsService } from '../plugins/news-reader/news.mjs';
import { createApp } from './server.mjs';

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

async function callSettings(settings, { method = 'GET', path = '/api/settings/ai', body = null } = {}) {
  const request = { method };
  const response = makeResponse();
  await settings.handle(request, response, new URL(path, 'http://localhost'), body, method === 'HEAD');
  return {
    status: response.statusCode,
    json: response.body ? JSON.parse(response.body) : null,
  };
}

test('ai-settings exports and three-state resolution with SQLite overrides plus reset and validation', () => {
  assert.equal(DEFAULT_CHAT_MODEL, '');
  assert.equal(DEFAULT_NEWS_MODEL, '');
  assert.equal(DEFAULT_NEWS_REASONING, 'low');
  assert.deepEqual(REASONING_LEVELS, ['', 'none', 'low', 'medium', 'high']);
  assert.ok(MODEL_ID_RE instanceof RegExp);

  const db = new DatabaseSync(':memory:');
  const catalog = {
    defaultModel: 'catalog/default',
    models: ['catalog/default', 'catalog/alt', 'web/chat', 'web/news'],
    updatedAt: '2026-12-20T00:00:00.000Z',
  };
  const env = {
    WB_CHAT_MODEL: 'env/chat',
    WB_CHAT_REASONING: 'high',
    WB_NEWS_MODEL: 'env/news',
    WB_NEWS_REASONING: 'medium',
  };
  const settings = createAiSettings({
    db,
    env,
    getCatalog: () => catalog,
    isOnline: () => true,
    getNewsStats: () => ({ queued: 3 }),
  });

  // Never silently writes defaults/env into SQLite on read.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_settings').get().n, 0);

  const initial = settings.getView();
  assert.equal(initial.ok, true);
  assert.deepEqual(initial.effective, {
    chatModel: 'env/chat',
    chatReasoning: 'high',
    newsModel: 'env/news',
    newsReasoning: 'medium',
  });
  assert.deepEqual(initial.overrides, {
    chatModel: '',
    chatReasoning: '',
    newsModel: '',
    newsReasoning: '',
  });
  assert.deepEqual(initial.defaults, {
    chatModel: DEFAULT_CHAT_MODEL,
    chatReasoning: '',
    newsModel: DEFAULT_NEWS_MODEL,
    newsReasoning: DEFAULT_NEWS_REASONING,
  });
  assert.deepEqual(initial.sources, {
    chatModel: 'server',
    chatReasoning: 'server',
    newsModel: 'server',
    newsReasoning: 'server',
  });
  assert.deepEqual(initial.catalog, catalog);
  assert.equal(initial.online, true);
  assert.deepEqual(initial.newsStats, { queued: 3 });

  const updated = settings.update({
    chatModel: 'web/chat',
    newsReasoning: 'low',
  });
  assert.equal(updated.effective.chatModel, 'web/chat');
  assert.equal(updated.sources.chatModel, 'web');
  assert.equal(updated.effective.newsReasoning, 'low');
  assert.equal(updated.sources.newsReasoning, 'web');
  assert.equal(updated.effective.newsModel, 'env/news');
  assert.equal(updated.sources.newsModel, 'server');
  assert.equal(updated.effective.chatReasoning, 'high');
  assert.equal(updated.sources.chatReasoning, 'server');
  const stored = JSON.parse(db.prepare('SELECT data_json FROM ai_settings WHERE id = 1').get().data_json);
  assert.deepEqual(stored, {
    chatModel: 'web/chat',
    chatReasoning: '',
    newsModel: '',
    newsReasoning: 'low',
  });

  const overrideSlot = settings.resolveSlot('chat', { model: 'catalog/alt', reasoning: 'none' });
  assert.deepEqual(overrideSlot, {
    model: 'catalog/alt',
    reasoning: 'none',
    modelSource: 'override',
    reasoningSource: 'override',
  });

  const resetChat = settings.update({ reset: 'chat' });
  assert.equal(resetChat.effective.chatModel, 'env/chat');
  assert.equal(resetChat.sources.chatModel, 'server');
  assert.equal(resetChat.overrides.chatModel, '');
  assert.equal(resetChat.effective.newsReasoning, 'low');
  assert.equal(resetChat.sources.newsReasoning, 'web');

  const resetAll = settings.update({ reset: true });
  assert.deepEqual(resetAll.overrides, {
    chatModel: '',
    chatReasoning: '',
    newsModel: '',
    newsReasoning: '',
  });
  assert.equal(resetAll.effective.chatModel, 'env/chat');
  assert.equal(resetAll.effective.newsReasoning, 'medium');

  // Catalog default only applies to chat when env override is absent.
  const catalogOnly = createAiSettings({
    db,
    env: {},
    getCatalog: () => catalog,
  });
  const view = catalogOnly.getView();
  assert.equal(view.effective.chatModel, 'catalog/default');
  assert.equal(view.sources.chatModel, 'server');
  assert.equal(view.effective.chatReasoning, '');
  assert.equal(view.sources.chatReasoning, 'default');
  assert.equal(view.effective.newsModel, DEFAULT_NEWS_MODEL);
  assert.equal(view.sources.newsModel, 'default');
  assert.equal(view.effective.newsReasoning, DEFAULT_NEWS_REASONING);
  assert.equal(view.sources.newsReasoning, 'default');

  assert.throws(
    () => catalogOnly.update({ chatModel: 'bad id!' }),
    error => error.status === 400 && /模型标识/.test(error.message)
  );
  assert.throws(
    () => catalogOnly.update({ chatModel: 'a..b' }),
    error => error.status === 400
  );
  assert.throws(
    () => catalogOnly.update({ chatModel: 'catalog/missing' }),
    error => error.status === 400 && /模型不在当前可用目录中/.test(error.message)
  );
  assert.throws(
    () => catalogOnly.update({ chatReasoning: 'extreme' }),
    error => error.status === 400
  );
  assert.throws(
    () => catalogOnly.update({ newsModel: 123 }),
    error => error.status === 400
  );
  assert.throws(
    () => catalogOnly.update({ reset: 'everything' }),
    error => error.status === 400
  );

  const cleared = catalogOnly.update({ chatModel: '' });
  assert.equal(cleared.overrides.chatModel, '');
  db.close();
});

test('settings HTTP handler and connection probe send exact relay contract and clean errors', async () => {
  const db = new DatabaseSync(':memory:');
  const fetched = [];
  const env = {
    HERMES_URL: 'http://hermes.test',
    HERMES_TOKEN: 'probe-token',
  };
  const settings = createAiSettings({
    db,
    env,
    getCatalog: () => ({ defaultModel: '', models: ['web/chat', 'catalog/alt'], updatedAt: '' }),
    fetchImpl: async (url, init = {}) => {
      fetched.push({ url: String(url), init, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'WB_PING_OK' } }] }),
      };
    },
  });

  const getRes = await callSettings(settings, { method: 'GET' });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.json.ok, true);
  assert.equal(getRes.json.online, false);

  const patchRes = await callSettings(settings, {
    method: 'PATCH',
    body: { chatModel: 'web/chat', chatReasoning: 'medium' },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.effective.chatModel, 'web/chat');
  assert.equal(patchRes.json.effective.chatReasoning, 'medium');

  const invalidRes = await callSettings(settings, {
    method: 'POST',
    body: { chatModel: 'unknown/model' },
  });
  assert.equal(invalidRes.status, 400);
  assert.match(invalidRes.json.error.message, /模型不在当前可用目录中/);

  const testRes = await callSettings(settings, {
    method: 'POST',
    path: '/api/settings/ai/test',
    body: { slot: 'news', model: 'catalog/alt', reasoning: 'high' },
  });
  assert.equal(testRes.status, 200);
  assert.equal(testRes.json.ok, true);
  assert.equal(testRes.json.model, 'catalog/alt');
  assert.equal(testRes.json.reasoning, 'high');
  assert.equal(typeof testRes.json.latencyMs, 'number');
  assert.equal(testRes.json.replyPreview, 'WB_PING_OK');
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, 'http://hermes.test/v1/chat/completions');
  assert.equal(fetched[0].init.method, 'POST');
  assert.match(fetched[0].init.headers['X-Hermes-Session-Key'], /^[0-9a-f]{64}$/);
  assert.equal(fetched[0].init.headers.Authorization, 'Bearer probe-token');
  assert.deepEqual(fetched[0].body, {
    model: 'hermes-agent',
    stream: false,
    messages: [
      { role: 'system', content: '只回复校验词 WB_PING_OK' },
      { role: 'user', content: '请按要求回复校验词' },
    ],
    wb_model: 'catalog/alt',
    wb_reasoning: 'high',
  });

  const newsProbe = await settings.testConnection({ slot: 'news' });
  assert.equal(newsProbe.ok, true);
  assert.equal(newsProbe.model, DEFAULT_NEWS_MODEL);
  assert.equal(newsProbe.reasoning, DEFAULT_NEWS_REASONING);
  assert.equal(fetched.at(-1).body.wb_model, undefined);
  assert.equal(fetched.at(-1).body.wb_reasoning, DEFAULT_NEWS_REASONING);

  delete env.HERMES_URL;
  const unconfigured = await callSettings(settings, {
    method: 'POST',
    path: '/api/settings/ai/test',
    body: {},
  });
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.json.error.code, 'not_configured');

  env.HERMES_URL = 'http://hermes.test';
  const failing = createAiSettings({
    db,
    env,
    fetchImpl: async () => {
      throw new Error('offline secret');
    },
  });
  await assert.rejects(
    () => failing.testConnection({}),
    error => error.status === 502 && error.code === 'upstream_error'
  );
  db.close();
});

test('relay catalog authentication, normalization, wb_model forwarding and strict /take', async (t) => {
  const AGENT = 'a'.repeat(32);
  const APP = 'b'.repeat(32);
  const SESSION = 'c'.repeat(64);
  const AGENT_AUTH = { authorization: `Bearer ${AGENT}` };
  const APP_AUTH = { authorization: `Bearer ${APP}` };
  const relay = createRelay({
    agentToken: AGENT,
    appToken: APP,
    loopbackPort: 0,
    publicPort: 0,
    takeTimeoutMs: 80,
    requestTimeoutMs: 5000,
  });
  t.after(async () => {
    await relay.close();
  });
  await relay.start();

  const post = (url, body, headers = {}) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  assert.equal((await post(`${relay.publicUrl}/catalog`, { models: ['a/b'] })).status, 401);
  assert.equal((await post(`${relay.publicUrl}/catalog`, { models: ['a/b'] }, APP_AUTH)).status, 401);
  assert.equal((await post(`${relay.publicUrl}/catalog`, { models: ['bad id!'] }, AGENT_AUTH)).status, 400);
  assert.equal((await post(`${relay.publicUrl}/catalog`, { models: ['a..b'] }, AGENT_AUTH)).status, 400);
  const tooMany = Array.from({ length: 401 }, (_, i) => `m/${i}`);
  assert.equal((await post(`${relay.publicUrl}/catalog`, { models: tooMany }, AGENT_AUTH)).status, 400);

  const catalogPayload = {
    defaultModel: 'agent-provider/auto/default-chat',
    models: [
      {
        id: 'agent-provider/auto/default-chat',
        label: 'Gemini Helium',
        group: '自动',
        tags: ['推荐'],
      },
      'agent-provider/auto/default-news',
    ],
  };
  const catalogRes = await post(`${relay.publicUrl}/catalog`, catalogPayload, AGENT_AUTH);
  assert.equal(catalogRes.status, 200);
  const catalogBody = await catalogRes.json();
  assert.equal(catalogBody.ok, true);
  assert.equal(relay.getCatalog().defaultModel, catalogPayload.defaultModel);
  assert.equal(relay.getCatalog().models.length, 2);
  assert.deepEqual(relay.getCatalog().models[0], {
    id: 'agent-provider/auto/default-chat',
    label: 'Gemini Helium',
    group: '自动',
    tags: ['推荐'],
  });
  assert.deepEqual(relay.getCatalog().models[1], {
    id: 'agent-provider/auto/default-news',
    label: 'agent-provider/auto/default-news',
    group: '',
    tags: [],
  });
  assert.ok(relay.getCatalog().updatedAt);
  assert.deepEqual(getRelayCatalog(), relay.getCatalog());

  const loopbackCatalog = await fetch(`${relay.loopbackUrl}/catalog`, {
    headers: APP_AUTH,
  });
  assert.equal(loopbackCatalog.status, 200);
  assert.deepEqual(await loopbackCatalog.json(), relay.getCatalog());
  assert.equal((await fetch(`${relay.loopbackUrl}/catalog`, { headers: AGENT_AUTH })).status, 401);

  assert.equal((await post(`${relay.publicUrl}/take`, { extra: 1 }, AGENT_AUTH)).status, 400);
  assert.equal((await post(`${relay.publicUrl}/take`, [], AGENT_AUTH)).status, 400);

  const chat = (body) => post(`${relay.loopbackUrl}/v1/chat/completions`, body, {
    ...APP_AUTH,
    'x-hermes-session-key': SESSION,
  });
  assert.equal((await chat({
    model: 'hermes-agent',
    stream: false,
    messages: [{ role: 'user', content: 'x' }],
    wb_model: 'bad..model',
  })).status, 400);
  assert.equal((await chat({
    model: 'hermes-agent',
    stream: false,
    messages: [{ role: 'user', content: 'x' }],
    wb_model: 123,
  })).status, 400);
  assert.equal((await chat({
    model: 'hermes-agent',
    stream: false,
    messages: [{ role: 'user', content: 'x' }],
    wb_reasoning: 'extreme',
  })).status, 400);

  const plainChatPromise = chat({
    model: 'hermes-agent',
    stream: false,
    messages: [{ role: 'user', content: 'plain' }],
  }).then(async r => ({ status: r.status, body: await r.json() }));
  const plainTake = await post(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(plainTake.status, 200);
  const plainTask = await plainTake.json();
  assert.deepEqual(Object.keys(plainTask).sort(), ['id', 'messages', 'session']);
  await post(`${relay.publicUrl}/reply`, {
    id: plainTask.id,
    session: SESSION,
    text: 'ok',
  }, AGENT_AUTH);
  assert.equal((await plainChatPromise).status, 200);

  const modelChatPromise = chat({
    model: 'hermes-agent',
    stream: false,
    messages: [{ role: 'user', content: 'modeled' }],
    wb_model: 'agent-provider/auto/default-news',
    wb_reasoning: 'low',
  }).then(async r => ({ status: r.status, body: await r.json() }));
  const modeledTake = await post(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(modeledTake.status, 200);
  const modeledTask = await modeledTake.json();
  assert.equal(modeledTask.wb_model, 'agent-provider/auto/default-news');
  assert.equal(modeledTask.wb_reasoning, 'low');
  assert.equal(modeledTask.messages[0].content, 'modeled');
  await post(`${relay.publicUrl}/reply`, {
    id: modeledTask.id,
    session: SESSION,
    text: 'ok2',
  }, AGENT_AUTH);
  assert.equal((await modelChatPromise).status, 200);

  const noneChatPromise = chat({
    model: 'hermes-agent',
    stream: false,
    messages: [{ role: 'user', content: 'auto overview' }],
    wb_model: 'agent-provider/auto/default-news',
    wb_reasoning: 'none',
  }).then(async r => ({ status: r.status, body: await r.json() }));
  const noneTake = await post(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(noneTake.status, 200);
  const noneTask = await noneTake.json();
  assert.equal(noneTask.wb_model, 'agent-provider/auto/default-news');
  assert.equal(noneTask.wb_reasoning, 'none');
  await post(`${relay.publicUrl}/reply`, {
    id: noneTask.id,
    session: SESSION,
    text: 'ok3',
  }, AGENT_AUTH);
  assert.equal((await noneChatPromise).status, 200);

  const emptyTake = await post(`${relay.publicUrl}/take`, {}, AGENT_AUTH);
  assert.equal(emptyTake.status, 204);
  await emptyTake.arrayBuffer();
});

function longOverview(marker = '测试') {
  return [
    '## 一句话',
    `${marker}新闻的核心结论已经公布，当前状态保持稳定，方便读者快速了解事件全貌与后续方向。`,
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

function makeNewsContext() {
  const root = mkdtempSync(join(tmpdir(), 'work-news-ai-settings-'));
  const dataDir = join(root, 'data');
  const newsDir = join(root, 'news');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(newsDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'workdashboard.sqlite'));
  return {
    root,
    dataDir,
    newsDir,
    db,
    cleanup() {
      try { db.close(); } catch { /* ignore */ }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function newsItem(overrides = {}) {
  return {
    id: '000000000000000000000001',
    title: '默认测试新闻',
    source: '测试来源',
    url: 'https://example.test/news/1',
    category: '科技与职业',
    channel: 'RSS',
    publishedAt: new Date().toISOString(),
    excerpt: '这是一段摘要。',
    body: '这是中文新闻正文第一段。\n\n这是第二段。',
    image: null,
    heat: 50,
    titleZh: '',
    summary: '预计算摘要',
    tags: ['测试'],
    ...overrides,
  };
}

function writeFeed(newsDir, items) {
  writeFileSync(join(newsDir, 'current.json'), JSON.stringify({
    updatedAt: new Date().toISOString(),
    errors: [],
    items,
  }));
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

test('news routes news and chat slots through aiSettings and uses tightened overview prompt', async () => {
  const ctx = makeNewsContext();
  try {
    const settingsDb = new DatabaseSync(':memory:');
    const aiSettings = createAiSettings({ db: settingsDb, env: {} });
    aiSettings.update({
      chatModel: 'agent-provider/auto/chat-choice',
      chatReasoning: 'medium',
    });
    const id = '111111111111111111111111';
    writeFeed(ctx.newsDir, [newsItem({
      id,
      titleZh: id,
      title: '路由测试新闻',
      body: '中文正文不需要翻译。',
      tags: ['中文'],
    })]);
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({ url: String(url), headers: init.headers || {}, body });
      const system = body.messages
        .filter(message => message.role === 'system')
        .map(message => String(message.content || ''))
        .join('\n');
      let content = longOverview('路由');
      if (system.includes('知识价值判断')) content = '{"level":"high","reason":"有长期参考价值"}';
      else if (system.includes('围绕当前新闻文章')) content = '文章对话回答。';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: 'assistant', content } }],
        }),
      };
    };
    const service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env: {
        NEWS_DIR: ctx.newsDir,
        HERMES_URL: 'http://hermes.test',
        HERMES_TOKEN: 'test-news-token',
      },
      fetchImpl,
      aiSettings,
    });

    const article = newsItem({
      id,
      titleZh: id,
      title: '路由测试新闻',
      body: '中文正文不需要翻译。',
      tags: ['中文'],
    });
    const generated = await service.generateOverviewForArticle(article);
    assert.equal(generated.cached, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.wb_model, undefined);
    assert.equal(calls[0].body.wb_reasoning, DEFAULT_NEWS_REASONING);
    const overviewPrompt = calls[0].body.messages[0].content;
    assert.match(overviewPrompt, /生成清晰的中文概述/);
    assert.ok(overviewPrompt.includes('每条关键事实控制在 20-45 字，总字数严格控制在 260-420 个中文字符内，不要超长。'));
    assert.match(overviewPrompt, /## 一句话/);
    assert.match(overviewPrompt, /## 关键事实/);
    assert.match(overviewPrompt, /## 为什么值得看/);
    assert.match(overviewPrompt, /即使正文为空、只有标题和摘要/);
    const ai = service.aiView(article, { aiTags: [] });
    assert.equal(ai.overviewNotice, '以上内容由 AI 根据已抓取资料整理，关键信息请以原文为准。');

    calls.length = 0;
    const chat = await callNews(service, 'POST', `/api/news/articles/${id}/chat`, {
      message: '这篇文章讲了什么？',
    });
    assert.equal(chat.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.wb_model, 'agent-provider/auto/chat-choice');
    assert.equal(calls[0].body.wb_reasoning, 'medium');

    calls.length = 0;
    const chatOverride = await callNews(service, 'POST', `/api/news/articles/${id}/chat`, {
      message: '换模型',
      model: 'agent-provider/auto/override-model',
      reasoning: 'high',
    });
    assert.equal(chatOverride.status, 200);
    assert.equal(calls[0].body.wb_model, 'agent-provider/auto/override-model');
    assert.equal(calls[0].body.wb_reasoning, 'high');

    calls.length = 0;
    const chatInvalid = await callNews(service, 'POST', `/api/news/articles/${id}/chat`, {
      message: '坏模型',
      model: 'bad id!',
    });
    assert.equal(chatInvalid.status, 400);
    assert.equal(calls.length, 0);

    calls.length = 0;
    const value = await callNews(service, 'POST', `/api/news/articles/${id}/value`, {});
    assert.equal(value.status, 200);
    assert.equal(calls[0].body.wb_model, 'agent-provider/auto/chat-choice');
    assert.equal(calls[0].body.wb_reasoning, 'medium');
    settingsDb.close();
  } finally {
    ctx.cleanup();
  }
});

test('worker fast-drains remaining queued jobs with chained timeout and exposes expanded stats', async () => {
  const ctx = makeNewsContext();
  try {
    const items = [1, 2, 3].map(index => newsItem({
      id: `99999999999999999999990${index}`,
      title: `快速处理新闻${index}`,
      titleZh: `快速处理新闻${index}`,
      body: `第${index}篇中文正文。`,
      summary: `已有摘要${index}`,
      tags: ['中文'],
    }));
    const fetchImpl = async (url, init = {}) => {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
      const userMessage = Array.isArray(body.messages)
        ? body.messages.find(message => message.role === 'user')
        : null;
      const payload = userMessage ? JSON.parse(userMessage.content) : {};
      const articles = Array.isArray(payload.articles) ? payload.articles : [];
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
                  overview: longOverview('快速'),
                })),
              }),
            },
          }],
        }),
      };
    };
    let currentNow = Date.parse('2026-12-23T09:00:00+08:00');
    const service = createNewsService({
      db: ctx.db,
      dataDir: ctx.dataDir,
      env: {
        NEWS_DIR: ctx.newsDir,
        HERMES_URL: 'http://127.0.0.1:18090',
        HERMES_TOKEN: 'test-news-token',
      },
      fetchImpl,
      now: () => currentNow,
    });
    const defaultStart = service.startWorker({ intervalMs: 60_000 });
    assert.equal(defaultStart.batchLimit, 100);
    await service.stopWorker();

    currentNow = Date.parse('2026-12-23T10:00:00+08:00');

    writeFeed(ctx.newsDir, items);
    const started = service.startWorker({ intervalMs: 60_000, batchLimit: 1 });
    assert.equal(started.running, true);
    assert.equal(started.intervalMs, 60_000);
    assert.equal(started.batchLimit, 1);
    const deadline = Date.now() + 8000;
    let stats = service.getWorkerStats();
    while (stats.queue.done < 3 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      stats = service.getWorkerStats();
    }
    assert.equal(stats.queue.done, 3);
    assert.equal(stats.queued, 0);
    assert.equal(stats.runningJobs, 0);
    assert.equal(stats.failedJobs, 0);
    assert.equal(stats.readyOverviews, 3);
    assert.equal(stats.totalSnapshots, 3);
    assert.ok(stats.lastRun);
    const stopped = await service.stopWorker();
    assert.equal(stopped.running, false);
  } finally {
    ctx.cleanup();
  }
});

test('frontend V2.1 settings page, quick switcher and static assets expose expected contracts', async () => {
  const envKeys = ['WB_PASSWORD_FILE', 'WB_MODE', 'WB_SYNC_FILE', 'WB_BACKUP_DIR', 'HERMES_URL', 'HERMES_TOKEN', 'NEWS_DIR', 'NEWS_WORKER'];
  const savedEnv = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];
  for (const key of envKeys) delete process.env[key];
  process.env.NEWS_WORKER = '0';
  const root = mkdtempSync(join(tmpdir(), 'work-news-frontend-'));
  let server = null;
  try {
    server = createApp(root);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const getText = async (path) => {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, `${path} should return 200`);
      return await response.text();
    };

    const index = await getText('/');
    assert.match(index, /<span class="uat-tag">V2\.\d+(?:\.\d+)?<\/span>/);
    assert.equal(index.includes('新闻体验版'), false);
    assert.match(index, /data-action="nav" data-view="settings"/);
    assert.match(index, /<span>设置<\/span>/);
    assert.match(index, /<script src="\/settings\.js" defer><\/script>\s*<script src="\/news\.js" defer><\/script>/);

    const login = await getText('/login');
    assert.match(login, /<h1 id="login-title">个人工作台<\/h1>/);
    assert.match(login, /<p class="login-sub">V2\.\d+(?:\.\d+)?<\/p>/);
    assert.equal(login.includes('v2.0.0'), false);
    assert.equal(login.includes('新闻体验版'), false);

    const settingsJs = await getText('/settings.js');
    assert.match(settingsJs, /window\.wbSettings\s*=\s*\{/);
    assert.match(settingsJs, /render:\s*render/);
    assert.match(settingsJs, /afterRender:\s*afterRender/);
    assert.match(settingsJs, /refresh:\s*refresh/);
    assert.match(settingsJs, /\/api\/settings\/ai/);
    assert.match(settingsJs, /\/api\/settings\/ai\/test/);
    assert.match(settingsJs, /function escapeHtml/);
    assert.match(settingsJs, /wb:ai-settings-changed/);
    for (const hook of [
      'chatModel', 'chatReasoning', 'newsModel', 'newsReasoning',
      'test-chat', 'test-news', 'reset-chat', 'reset-news', 'reset-all', 'save',
      'AI 模型', '调整后只对新的对话和新闻整理生效，不影响已有项目与笔记。',
      '日常助手', '用于日常问答、项目跟进、看图和文章讨论',
      '新闻整理', '用于自动整理新闻要点、翻译标题和补充标签',
      '思考深度', '测试一下', '恢复默认', '选择即自动保存', 'settings-save-toast', '恢复全部默认',
      '已自定义', '默认配置', '使用默认',
      '运行状态', '助手在线', '助手离线', '刷新',
      '已整理', '待整理', '整理中', '异常',
      '模型接口与访问密钥由服务端统一保管，浏览器不会存留任何凭据。AI 提出的项目或任务修改，仍需你确认后才会生效。',
    ]) {
      assert.ok(settingsJs.includes(hook), 'settings.js should include ' + hook);
    }

    const appJs = await getText('/app.js');
    assert.match(appJs, /settings:\s*\['设置',\s*'调整助手与新闻整理模型'\]/);
    assert.match(appJs, /ui\.view === 'settings'/);
    assert.match(appJs, /window\.wbSettings/);
    assert.match(appJs, /window\.wbSettings\.afterRender\(root\)/);

    const extrasJs = await getText('/extras.js');
    for (const hook of [
      'assistant-model-bar',
      '对话模型',
      "/api/settings/ai",
      'wb:ai-settings-changed',
      '[data-action="nav"][data-view="settings"]',
      'selectedQuickModel',
      '{ model: selectedQuickModel }',
      "fetch('/api/extra/chat'",
    ]) {
      assert.ok(extrasJs.includes(hook), 'extras.js should include ' + hook);
    }

    const styleCss = await getText('/style.css');
    for (const hook of [
      '.settings-page',
      '.settings-slot',
      '.settings-grid',
      '.settings-source-badge',
      '.assistant-model-bar',
      '@media (max-width: 480px)',
      'grid-template-columns: minmax(0, 1fr);',
    ]) {
      assert.ok(styleCss.includes(hook), 'style.css should include ' + hook);
    }
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});
