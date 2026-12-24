import { createHash } from 'node:crypto';

export const DEFAULT_CHAT_MODEL = process.env.WB_DEFAULT_CHAT_MODEL || '';
export const DEFAULT_NEWS_MODEL = process.env.WB_DEFAULT_NEWS_MODEL || '';
export const DEFAULT_NEWS_REASONING = 'low';
export const REASONING_LEVELS = ['', 'none', 'low', 'medium', 'high'];
export const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,120}$/;
const PROBE_SESSION_KEY = createHash('sha256').update('workdashboard:settings:probe').digest('hex');

const OVERRIDE_KEYS = ['chatModel', 'chatReasoning', 'newsModel', 'newsReasoning'];
const NON_EMPTY_REASONING = ['none', 'low', 'medium', 'high'];

class AiSettingsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new AiSettingsError(status, code, message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function emptyOverrides() {
  return {
    chatModel: '',
    chatReasoning: '',
    newsModel: '',
    newsReasoning: '',
  };
}

function defaultCapabilities() {
  return {
    memoryHistory: false,
    docCollaboration: false,
  };
}

function defaultModules() {
  return {
    news: true,
    learning: true,
  };
}

function defaultsView() {
  return {
    chatModel: DEFAULT_CHAT_MODEL,
    chatReasoning: '',
    newsModel: DEFAULT_NEWS_MODEL,
    newsReasoning: DEFAULT_NEWS_REASONING,
  };
}

function validModelFormat(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 120
    && !value.includes('..')
    && MODEL_ID_RE.test(value);
}

function validReasoning(value, { allowEmpty = true } = {}) {
  if (typeof value !== 'string') return false;
  if (value === '') return allowEmpty;
  return NON_EMPTY_REASONING.includes(value);
}

function normalizeCatalog(raw) {
  if (!isPlainObject(raw)) {
    return { models: [], defaultModel: '', updatedAt: '' };
  }
  const models = Array.isArray(raw.models) ? raw.models : [];
  const defaultModel = typeof raw.defaultModel === 'string' ? raw.defaultModel.trim() : '';
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
  return { models, defaultModel, updatedAt };
}

function catalogModelIds(catalog) {
  const ids = [];
  if (!catalog || !Array.isArray(catalog.models)) return ids;
  for (const entry of catalog.models) {
    if (typeof entry === 'string') {
      const id = entry.trim();
      if (id) ids.push(id);
    } else if (isPlainObject(entry) && typeof entry.id === 'string') {
      const id = entry.id.trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}

function extractReply(data) {
  if (!data || typeof data !== 'object') return '';
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  let content = choice && choice.message ? choice.message.content : undefined;
  if (content === undefined && data.message) content = data.message.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        return part && typeof part.text === 'string' ? part.text : '';
      })
      .join('')
      .trim();
  }
  if (typeof data.reply === 'string') return data.reply.trim();
  if (typeof data.output_text === 'string') return data.output_text.trim();
  return '';
}

function sendJson(response, status, payload, isHead, extraHeaders = {}) {
  if (!response || response.writableEnded) return;
  const text = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  response.writeHead(status, headers);
  if (isHead) response.end();
  else response.end(text);
}

export function createAiSettings({
  db,
  env = process.env,
  getCatalog = null,
  isOnline = null,
  getNewsStats = null,
  fetchImpl = null,
} = {}) {
  if (!db) throw new Error('ai-settings: database is required');

  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      data_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  function readStored() {
    let row;
    try {
      row = db.prepare('SELECT data_json, updated_at FROM ai_settings WHERE id = 1').get();
    } catch {
      row = null;
    }
    const overrides = emptyOverrides();
    const capabilities = defaultCapabilities();
    const modules = defaultModules();
    let updatedAt = '';
    if (row) {
      updatedAt = typeof row.updated_at === 'string' ? row.updated_at : '';
      try {
        const parsed = JSON.parse(row.data_json);
        if (isPlainObject(parsed)) {
          for (const key of OVERRIDE_KEYS) {
            if (typeof parsed[key] === 'string') overrides[key] = parsed[key];
          }
          if (isPlainObject(parsed.capabilities)) {
            if (typeof parsed.capabilities.memoryHistory === 'boolean') capabilities.memoryHistory = parsed.capabilities.memoryHistory;
            if (typeof parsed.capabilities.docCollaboration === 'boolean') capabilities.docCollaboration = parsed.capabilities.docCollaboration;
          }
          if (isPlainObject(parsed.modules)) {
            if (typeof parsed.modules.news === 'boolean') modules.news = parsed.modules.news;
            if (typeof parsed.modules.learning === 'boolean') modules.learning = parsed.modules.learning;
          }
        }
      } catch {
        // Corrupted JSON is treated as no overrides.
      }
    }
    validateStoredOverrides(overrides);
    return { overrides, capabilities, modules, updatedAt };
  }

  function validateStoredOverrides(overrides) {
    for (const key of ['chatModel', 'newsModel']) {
      const value = overrides[key];
      if (value && !validModelFormat(value)) overrides[key] = '';
    }
    for (const key of ['chatReasoning', 'newsReasoning']) {
      const value = overrides[key];
      if (value && !validReasoning(value, { allowEmpty: false })) overrides[key] = '';
    }
  }

  function writeStored(overrides, capabilities = null, modules = null) {
    const prev = readStored();
    const caps = capabilities || prev.capabilities;
    const mods = modules || prev.modules;
    const updatedAt = new Date().toISOString();
    const data = {
      chatModel: overrides.chatModel || '',
      chatReasoning: overrides.chatReasoning || '',
      newsModel: overrides.newsModel || '',
      newsReasoning: overrides.newsReasoning || '',
    };
    if (caps.memoryHistory || caps.docCollaboration) data.capabilities = caps;
    if (mods.news === false || mods.learning === false) data.modules = mods;
    db.prepare(`
      INSERT INTO ai_settings (id, data_json, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        data_json = excluded.data_json,
        updated_at = excluded.updated_at
    `).run(JSON.stringify(data), updatedAt);
    return updatedAt;
  }

  function readCatalog() {
    if (typeof getCatalog !== 'function') {
      return { models: [], defaultModel: '', updatedAt: '' };
    }
    try {
      return normalizeCatalog(getCatalog());
    } catch {
      return { models: [], defaultModel: '', updatedAt: '' };
    }
  }

  function envValue(name) {
    if (!env || typeof env !== 'object') return '';
    const raw = env[name];
    return typeof raw === 'string' ? raw.trim() : '';
  }

  function validateModel(value, catalog, { allowEmpty = true } = {}) {
    if (typeof value !== 'string') {
      fail(400, 'invalid_request', '模型标识必须是字符串');
    }
    const normalized = value.trim();
    if (normalized === '') {
      if (allowEmpty) return '';
      fail(400, 'invalid_request', '模型标识不能为空');
    }
    if (!validModelFormat(normalized)) {
      fail(400, 'invalid_request', '模型标识格式无效：仅允许字母、数字、点、下划线、冒号、斜杠和连字符，且不能包含 ..');
    }
    const ids = catalogModelIds(catalog);
    if (ids.length > 0 && !ids.includes(normalized)) {
      fail(400, 'invalid_request', `模型不在当前可用目录中：${normalized}`);
    }
    return normalized;
  }

  function validateReasoning(value) {
    if (typeof value !== 'string') {
      fail(400, 'invalid_request', '推理档位必须是字符串');
    }
    const normalized = value.trim();
    if (!REASONING_LEVELS.includes(normalized)) {
      fail(400, 'invalid_request', '推理档位无效，仅支持留空、none、low、medium、high');
    }
    return normalized;
  }

  function resolveSlotInternal(slot, override = {}, overrides = null, catalog = null) {
    if (slot !== 'chat' && slot !== 'news') {
      fail(400, 'invalid_request', 'slot 必须是 chat 或 news');
    }
    const stored = overrides || readStored().overrides;
    const cat = catalog || readCatalog();
    const ids = catalogModelIds(cat);

    const modelKey = slot === 'chat' ? 'chatModel' : 'newsModel';
    const reasoningKey = slot === 'chat' ? 'chatReasoning' : 'newsReasoning';
    const envModelName = slot === 'chat' ? 'WB_CHAT_MODEL' : 'WB_NEWS_MODEL';
    const envReasoningName = slot === 'chat' ? 'WB_CHAT_REASONING' : 'WB_NEWS_REASONING';
    const defaultModel = slot === 'chat' ? DEFAULT_CHAT_MODEL : DEFAULT_NEWS_MODEL;
    const defaultReasoning = slot === 'chat' ? '' : DEFAULT_NEWS_REASONING;

    let model = '';
    let modelSource = 'default';
    const storedModel = stored[modelKey];
    if (storedModel && validModelFormat(storedModel) && (ids.length === 0 || ids.includes(storedModel))) {
      model = storedModel;
      modelSource = 'web';
    } else {
      const envModel = envValue(envModelName);
      if (envModel && validModelFormat(envModel)) {
        model = envModel;
        modelSource = 'server';
      } else if (slot === 'chat' && cat.defaultModel && validModelFormat(cat.defaultModel)) {
        model = cat.defaultModel;
        modelSource = 'server';
      } else {
        model = defaultModel;
        modelSource = 'default';
      }
    }

    let reasoning = '';
    let reasoningSource = 'default';
    const storedReasoning = stored[reasoningKey];
    if (storedReasoning && validReasoning(storedReasoning, { allowEmpty: false })) {
      reasoning = storedReasoning;
      reasoningSource = 'web';
    } else {
      const envReasoning = envValue(envReasoningName);
      if (envReasoning && validReasoning(envReasoning, { allowEmpty: false })) {
        reasoning = envReasoning;
        reasoningSource = 'server';
      } else {
        reasoning = defaultReasoning;
        reasoningSource = 'default';
      }
    }

    const overrideModel = override && typeof override.model === 'string' ? override.model.trim() : '';
    if (overrideModel && validModelFormat(overrideModel) && (ids.length === 0 || ids.includes(overrideModel))) {
      model = overrideModel;
      modelSource = 'override';
    }
    const overrideReasoning = override && typeof override.reasoning === 'string'
      ? override.reasoning.trim()
      : '';
    if (overrideReasoning && validReasoning(overrideReasoning, { allowEmpty: false })) {
      reasoning = overrideReasoning;
      reasoningSource = 'override';
    }

    return { model, reasoning, modelSource, reasoningSource };
  }

  function resolveSlot(slot, override = {}) {
    return resolveSlotInternal(slot, isPlainObject(override) ? override : {});
  }

  function getView() {
    const { overrides, capabilities, modules } = readStored();
    const catalog = readCatalog();
    const chat = resolveSlotInternal('chat', {}, overrides, catalog);
    const news = resolveSlotInternal('news', {}, overrides, catalog);
    let online = false;
    if (typeof isOnline === 'function') {
      try {
        online = Boolean(isOnline());
      } catch {
        online = false;
      }
    }
    let newsStats = null;
    if (typeof getNewsStats === 'function') {
      try {
        newsStats = getNewsStats();
      } catch {
        newsStats = null;
      }
    }
    return {
      ok: true,
      effective: {
        chatModel: chat.model,
        chatReasoning: chat.reasoning,
        newsModel: news.model,
        newsReasoning: news.reasoning,
      },
      overrides: { ...overrides },
      defaults: defaultsView(),
      sources: {
        chatModel: chat.modelSource,
        chatReasoning: chat.reasoningSource,
        newsModel: news.modelSource,
        newsReasoning: news.reasoningSource,
      },
      catalog: {
        models: catalog.models,
        defaultModel: catalog.defaultModel,
        updatedAt: catalog.updatedAt,
      },
      capabilities,
      modules,
      online,
      newsStats,
    };
  }

  function getCapabilities() {
    return readStored().capabilities;
  }

  function getModules() {
    return readStored().modules;
  }

  function update(body) {
    if (!isPlainObject(body)) {
      fail(400, 'invalid_request', '请求体必须是对象');
    }
    const { overrides, capabilities, modules } = readStored();
    const catalog = readCatalog();
    let touched = false;

    if (Object.prototype.hasOwnProperty.call(body, 'reset')) {
      const reset = body.reset;
      if (reset === true) {
        Object.assign(overrides, emptyOverrides());
        touched = true;
      } else if (reset === 'chat') {
        overrides.chatModel = '';
        overrides.chatReasoning = '';
        touched = true;
      } else if (reset === 'news') {
        overrides.newsModel = '';
        overrides.newsReasoning = '';
        touched = true;
      } else {
        fail(400, 'invalid_request', 'reset 必须是 true、chat 或 news');
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, 'chatModel')) {
      overrides.chatModel = validateModel(body.chatModel, catalog);
      touched = true;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'chatReasoning')) {
      overrides.chatReasoning = validateReasoning(body.chatReasoning);
      touched = true;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'newsModel')) {
      overrides.newsModel = validateModel(body.newsModel, catalog);
      touched = true;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'newsReasoning')) {
      overrides.newsReasoning = validateReasoning(body.newsReasoning);
      touched = true;
    }
    if (isPlainObject(body.capabilities)) {
      if (typeof body.capabilities.memoryHistory === 'boolean') {
        capabilities.memoryHistory = body.capabilities.memoryHistory;
        touched = true;
      }
      if (typeof body.capabilities.docCollaboration === 'boolean') {
        capabilities.docCollaboration = body.capabilities.docCollaboration;
        touched = true;
      }
    }
    if (isPlainObject(body.modules)) {
      if (typeof body.modules.news === 'boolean') {
        modules.news = body.modules.news;
        touched = true;
      }
      if (typeof body.modules.learning === 'boolean') {
        modules.learning = body.modules.learning;
        touched = true;
      }
    }

    if (touched) writeStored(overrides, capabilities, modules);
    return getView();
  }

  async function testConnection(body = {}) {
    const input = body === null || body === undefined ? {} : body;
    if (!isPlainObject(input)) {
      fail(400, 'invalid_request', '请求体必须是对象');
    }
    let slot = 'chat';
    if (Object.prototype.hasOwnProperty.call(input, 'slot') && input.slot !== undefined) {
      if (input.slot !== 'chat' && input.slot !== 'news') {
        fail(400, 'invalid_request', 'slot 必须是 chat 或 news');
      }
      slot = input.slot;
    }
    const catalog = readCatalog();
    let modelOverride = '';
    let reasoningOverride = '';
    if (Object.prototype.hasOwnProperty.call(input, 'model') && input.model !== undefined && input.model !== null) {
      modelOverride = validateModel(input.model, catalog, { allowEmpty: true });
    }
    if (Object.prototype.hasOwnProperty.call(input, 'reasoning') && input.reasoning !== undefined && input.reasoning !== null) {
      reasoningOverride = validateReasoning(input.reasoning);
    }

    const baseUrl = typeof env?.HERMES_URL === 'string' ? env.HERMES_URL.trim() : '';
    const token = typeof env?.HERMES_TOKEN === 'string' ? env.HERMES_TOKEN.trim() : '';
    if (!baseUrl || !token) {
      fail(503, 'not_configured', 'Hermes 尚未配置，无法测试连接');
    }

    const target = resolveSlot(slot, {
      model: modelOverride,
      reasoning: reasoningOverride,
    });
    const model = target.model || '';
    const reasoning = target.reasoning || '';

    const payload = {
      model: 'hermes-agent',
      stream: false,
      messages: [
        { role: 'system', content: '只回复校验词 WB_PING_OK' },
        { role: 'user', content: '请按要求回复校验词' },
      ],
    };
    if (model) payload.wb_model = model;
    if (reasoning) payload.wb_reasoning = reasoning;

    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    if (typeof timer.unref === 'function') timer.unref();
    const startedAt = Date.now();
    let response;
    try {
      response = await doFetch(`${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Hermes-Session-Key': PROBE_SESSION_KEY,
        },
        redirect: 'error',
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      fail(502, 'upstream_error', '助手暂时不可用，请稍后重试');
    }
    let data;
    try {
      if (!response || response.ok === false || (typeof response.status === 'number' && (response.status < 200 || response.status >= 300))) {
        fail(502, 'upstream_error', '助手暂时不可用，请稍后重试');
      }
      try {
        data = await response.json();
      } catch {
        fail(502, 'upstream_error', '助手返回内容无法解析');
      }
      const reply = extractReply(data);
      if (!reply) fail(502, 'upstream_error', '助手未返回有效内容');
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const replyPreview = reply.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
      return {
        ok: true,
        model,
        reasoning,
        latencyMs,
        replyPreview,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function handle(request, response, url, body, isHead) {
    const method = String(request?.method || 'GET').toUpperCase();
    const pathname = url && typeof url.pathname === 'string'
      ? url.pathname
      : typeof url === 'string'
        ? new URL(url, 'http://localhost').pathname
        : '';
    try {
      if (pathname === '/api/settings/ai') {
        if (method === 'GET' || method === 'HEAD') {
          const payload = getView();
          sendJson(response, 200, payload, Boolean(isHead || method === 'HEAD'));
          return payload;
        }
        if (method === 'POST' || method === 'PATCH') {
          const payload = update(body);
          sendJson(response, 200, payload, Boolean(isHead));
          return payload;
        }
        sendJson(response, 405, { error: { code: 'method_not_allowed', message: '仅支持 GET、HEAD、POST 或 PATCH 请求' } }, Boolean(isHead), {
          Allow: 'GET, HEAD, POST, PATCH',
        });
        return null;
      }
      if (pathname === '/api/settings/ai/test') {
        if (method !== 'POST') {
          sendJson(response, 405, { error: { code: 'method_not_allowed', message: '仅支持 POST 请求' } }, Boolean(isHead), {
            Allow: 'POST',
          });
          return null;
        }
        const payload = await testConnection(body);
        sendJson(response, 200, payload, Boolean(isHead));
        return payload;
      }
      sendJson(response, 404, { error: { code: 'not_found', message: '接口不存在' } }, Boolean(isHead));
      return null;
    } catch (error) {
      const status = error && Number.isInteger(error.status) ? error.status : 500;
      const code = error && typeof error.code === 'string'
        ? error.code
        : status >= 400 && status < 500
          ? 'invalid_request'
          : 'internal_error';
      const message = error && typeof error.message === 'string' && status < 500
        ? error.message
        : error instanceof AiSettingsError
          ? error.message
          : '请求失败';
      if (status >= 500 && !(error instanceof AiSettingsError)) {
        console.error('ai-settings request failed', error);
      }
      sendJson(response, status, { error: { code, message } }, Boolean(isHead));
      return null;
    }
  }

  return {
    getView,
    update,
    resolveSlot,
    getCapabilities,
    getModules,
    testConnection,
    handle,
  };
}
