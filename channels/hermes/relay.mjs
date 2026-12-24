import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const LOOPBACK_HOST = '127.0.0.1';
const LOOPBACK_PORT = 18090;
const PUBLIC_HOST = process.env.WB_RELAY_HOST || '127.0.0.1';
const PUBLIC_PORT = 8081;
const HERMES_URL = 'http://127.0.0.1:18090';
const SESSION_KEY_RE = /^[0-9a-f]{64}$/;
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);
const FORBIDDEN_BODY_FIELDS = ['tools', 'functions', 'tool_choice', 'parallel_tool_calls'];
const FORBIDDEN_MESSAGE_FIELDS = ['tool_calls', 'function_call'];
const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,120}$/;
const REASONING_LEVELS = new Set(['none', 'low', 'medium', 'high']);
const CAPABILITY_MODES = new Set(['restricted', 'work_assist', 'learning_generate']);
const MAX_CATALOG_MODELS = 400;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_IMAGE_CHARS = 1_500_000;
const MAX_TOTAL_IMAGE_CHARS = 3_500_000;
const MAX_IMAGES_PER_MESSAGE = 4;
const ONLINE_WINDOW_MS = 40_000;
const liveRelays = new Set();

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

function safeEqualText(a, b) {
  return timingSafeEqual(sha256(a), sha256(b));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function hasOnlyKeys(obj, allowedKeys) {
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!allowedKeys.includes(key)) return false;
  }
  return true;
}

function matchesImageMagic(mime, data) {
  if (mime === 'png') {
    return (
      data.length >= 8 &&
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    );
  }
  if (mime === 'jpeg') {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mime === 'gif') {
    if (data.length < 6) return false;
    const header = data.subarray(0, 6).toString('latin1');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (mime === 'webp') {
    return (
      data.length >= 12 &&
      data.subarray(0, 4).toString('latin1') === 'RIFF' &&
      data.subarray(8, 12).toString('latin1') === 'WEBP'
    );
  }
  return false;
}

function isValidInlineImage(url) {
  if (typeof url !== 'string' || url.length > MAX_IMAGE_CHARS) return false;
  const match = IMAGE_DATA_URL_RE.exec(url);
  if (!match) return false;
  const mime = match[1];
  const payload = match[2];
  if (payload.length === 0 || payload.length % 4 !== 0) return false;
  const padIndex = payload.indexOf('=');
  if (padIndex !== -1 && padIndex < payload.length - 2) return false;
  let data;
  try {
    data = Buffer.from(payload, 'base64');
  } catch {
    return false;
  }
  if (data.toString('base64') !== payload) return false;
  return matchesImageMagic(mime, data);
}

function validateMultimodalContent(parts, config) {
  if (
    !Array.isArray(parts) ||
    parts.length < 2 ||
    parts.length > 1 + MAX_IMAGES_PER_MESSAGE
  ) {
    return null;
  }
  let hasText = false;
  let imageCount = 0;
  let totalImageChars = 0;
  const content = [];
  for (const part of parts) {
    if (!isPlainObject(part)) return null;
    if (part.type === 'text') {
      if (hasText) return null;
      if (!hasOnlyKeys(part, ['type', 'text'])) return null;
      if (typeof part.text !== 'string' || part.text.length > config.maxMessageChars) {
        return null;
      }
      hasText = true;
      content.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      if (!hasOnlyKeys(part, ['type', 'image_url'])) return null;
      const image = part.image_url;
      if (!isPlainObject(image) || !hasOnlyKeys(image, ['url'])) return null;
      if (typeof image.url !== 'string') return null;
      if (imageCount >= MAX_IMAGES_PER_MESSAGE) return null;
      if (image.url.length > MAX_IMAGE_CHARS) return null;
      totalImageChars += image.url.length;
      if (totalImageChars > MAX_TOTAL_IMAGE_CHARS) return null;
      if (!isValidInlineImage(image.url)) return null;
      imageCount += 1;
      content.push({ type: 'image_url', image_url: { url: image.url } });
    } else {
      return null;
    }
  }
  if (!hasText || imageCount < 1) return null;
  return content;
}

function readKeyFile(path, label) {
  let value;
  try {
    value = readFileSync(path, 'utf8').trim();
  } catch {
    throw new Error(`relay: cannot read ${label} key`);
  }
  if (value.length < 32 || CONTROL_OR_SPACE_RE.test(value)) {
    throw new Error(`relay: invalid ${label} key`);
  }
  return value;
}

export function loadKeysFromDir(dir) {
  if (typeof dir !== 'string' || dir.length === 0) {
    throw new Error('relay: missing key directory');
  }
  const agent = readKeyFile(join(dir, 'agent'), 'agent');
  const app = readKeyFile(join(dir, 'app'), 'app');
  if (safeEqualText(agent, app)) {
    throw new Error('relay: keys must differ');
  }
  return { agent, app };
}

export function configureFromEnv(env = process.env) {
  const keys = loadKeysFromDir(env.WB_RELAY_DIR);
  env.HERMES_TOKEN = keys.app;
  env.HERMES_URL = HERMES_URL;
  return keys;
}

function validateKeyPair(agentToken, appToken) {
  if (
    typeof agentToken !== 'string' ||
    typeof appToken !== 'string' ||
    agentToken.length < 32 ||
    appToken.length < 32 ||
    CONTROL_OR_SPACE_RE.test(agentToken) ||
    CONTROL_OR_SPACE_RE.test(appToken) ||
    safeEqualText(agentToken, appToken)
  ) {
    throw new Error('relay: invalid key pair');
  }
}

function intOption(value, fallback, min = 1) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error('relay: invalid option');
  }
  return value;
}

function portOption(value, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error('relay: invalid port');
  }
  return value;
}

function pathOnly(url) {
  if (typeof url !== 'string') return '';
  const i = url.indexOf('?');
  return i === -1 ? url : url.slice(0, i);
}

function sendJson(res, status, payload, extraHeaders) {
  if (!res || res.writableEnded || res.destroyed) return false;
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  try {
    res.writeHead(status, headers);
    res.end(body);
    return true;
  } catch {
    try {
      res.destroy();
    } catch {
      // ignore
    }
    return false;
  }
}

function sendEmpty(res, status) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try {
    res.writeHead(status, {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'close',
    });
    res.end();
    return true;
  } catch {
    try {
      res.destroy();
    } catch {
      // ignore
    }
    return false;
  }
}

function sendError(res, status, message, type = 'invalid_request_error', extraHeaders) {
  return sendJson(res, status, { error: { message, type } }, extraHeaders);
}

function bodyErrorStatus(status) {
  if (status === 413) return 'payload too large';
  if (status === 408) return 'request timeout';
  return 'invalid json';
}

function readJsonBody(req, maxBytes, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const chunks = [];
    let total = 0;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('aborted', onAborted);
    };

    const done = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!result.ok) {
        try {
          req.resume();
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        done({ ok: false, status: 413 });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      try {
        const text = Buffer.concat(chunks, total).toString('utf8');
        const value = JSON.parse(text);
        done({ ok: true, value });
      } catch {
        done({ ok: false, status: 400 });
      }
    };

    const onAborted = () => done({ ok: false, status: 400 });
    const onError = () => done({ ok: false, status: 400 });

    const contentLength = req.headers['content-length'];
    if (contentLength !== undefined) {
      const n = Number(contentLength);
      if (!Number.isFinite(n) || n < 0) {
        done({ ok: false, status: 400 });
        return;
      }
      if (n > maxBytes) {
        done({ ok: false, status: 413 });
        return;
      }
    }

    timer = setTimeout(() => done({ ok: false, status: 408 }), timeoutMs);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('error', onError);
  });
}

function validateCatalogPayload(body) {
  if (!isPlainObject(body)) return null;
  if (!Array.isArray(body.models) || body.models.length > MAX_CATALOG_MODELS) return null;
  let defaultModel = '';
  if (body.defaultModel !== undefined && body.defaultModel !== null) {
    if (typeof body.defaultModel !== 'string') return null;
    const trimmed = body.defaultModel.trim();
    if (trimmed.length > 0) {
      if (trimmed.length > 120 || trimmed.includes('..') || !MODEL_ID_RE.test(trimmed)) return null;
      defaultModel = trimmed;
    }
  }
  const models = [];
  const seen = new Set();
  for (const raw of body.models) {
    let entry;
    if (typeof raw === 'string') {
      entry = { id: raw.trim(), label: '', group: '', tags: [] };
    } else if (isPlainObject(raw)) {
      if (typeof raw.id !== 'string') return null;
      const id = raw.id.trim();
      let label = '';
      if (raw.label !== undefined && raw.label !== null) {
        if (typeof raw.label !== 'string') return null;
        label = raw.label.trim().slice(0, 120);
      }
      let group = '';
      if (raw.group !== undefined && raw.group !== null) {
        if (typeof raw.group !== 'string') return null;
        group = raw.group.trim().slice(0, 80);
      }
      let tags = [];
      if (raw.tags !== undefined && raw.tags !== null) {
        if (!Array.isArray(raw.tags)) return null;
        tags = [];
        for (const tag of raw.tags.slice(0, 20)) {
          if (typeof tag !== 'string') return null;
          const value = tag.trim().slice(0, 60);
          if (value && !tags.includes(value)) tags.push(value);
        }
      }
      entry = { id, label, group, tags };
    } else {
      return null;
    }
    if (entry.id.length === 0 || entry.id.length > 120 || entry.id.includes('..') || !MODEL_ID_RE.test(entry.id)) {
      return null;
    }
    if (!entry.label) entry.label = entry.id;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push(entry);
  }
  return { defaultModel, models };
}

function validateChatPayload(body, config) {
  if (!isPlainObject(body)) return null;
  if (body.model !== 'hermes-agent') return null;
  if (body.stream !== false) return null;
  for (const key of FORBIDDEN_BODY_FIELDS) {
    if (hasOwn(body, key)) return null;
  }
  let wbModel;
  if (hasOwn(body, 'wb_model')) {
    if (
      typeof body.wb_model !== 'string'
      || body.wb_model.length === 0
      || body.wb_model.length > 120
      || body.wb_model.includes('..')
      || !MODEL_ID_RE.test(body.wb_model)
    ) {
      return null;
    }
    wbModel = body.wb_model;
  }
  let wbReasoning;
  if (hasOwn(body, 'wb_reasoning')) {
    if (typeof body.wb_reasoning !== 'string' || !REASONING_LEVELS.has(body.wb_reasoning)) return null;
    wbReasoning = body.wb_reasoning;
  }
  let wbCapability;
  if (hasOwn(body, 'wb_capability')) {
    if (typeof body.wb_capability !== 'string' || !CAPABILITY_MODES.has(body.wb_capability)) return null;
    wbCapability = body.wb_capability;
  }
  if (!Array.isArray(body.messages)) return null;
  if (body.messages.length === 0 || body.messages.length > config.maxMessages) return null;

  let lastUserIndex = -1;
  for (let i = 0; i < body.messages.length; i += 1) {
    const raw = body.messages[i];
    if (isPlainObject(raw) && raw.role === 'user') lastUserIndex = i;
  }

  const messages = [];
  for (let i = 0; i < body.messages.length; i += 1) {
    const raw = body.messages[i];
    if (!isPlainObject(raw)) return null;
    if (!ALLOWED_ROLES.has(raw.role)) return null;
    for (const key of FORBIDDEN_MESSAGE_FIELDS) {
      if (hasOwn(raw, key)) return null;
    }
    let content;
    if (typeof raw.content === 'string') {
      if (raw.content.length > config.maxMessageChars) return null;
      content = raw.content;
    } else if (Array.isArray(raw.content)) {
      if (raw.role !== 'user' || i !== lastUserIndex) return null;
      content = validateMultimodalContent(raw.content, config);
      if (!content) return null;
    } else {
      return null;
    }
    messages.push({ role: raw.role, content });
  }
  return { messages, wbModel, wbReasoning, wbCapability };
}

export function createRelay(options = {}) {
  const agentToken = options.agentToken;
  const appToken = options.appToken;
  validateKeyPair(agentToken, appToken);

  const config = {
    loopbackHost: options.loopbackHost ?? LOOPBACK_HOST,
    loopbackPort: portOption(options.loopbackPort, LOOPBACK_PORT),
    publicHost: options.publicHost ?? PUBLIC_HOST,
    publicPort: portOption(options.publicPort, PUBLIC_PORT),
    requestTimeoutMs: intOption(options.requestTimeoutMs, 55_000),
    takeTimeoutMs: intOption(options.takeTimeoutMs, 15_000),
    bodyTimeoutMs: intOption(options.bodyTimeoutMs, 10_000),
    maxBodyBytes: intOption(options.maxBodyBytes, 5 * 1024 * 1024),
    maxMessages: intOption(options.maxMessages, 64),
    maxMessageChars: intOption(options.maxMessageChars, 120_000),
    maxReplyChars: intOption(options.maxReplyChars, 262_144),
    maxTasks: intOption(options.maxTasks, 128),
    maxQueue: intOption(options.maxQueue, 100),
    maxWaiters: intOption(options.maxWaiters, 64),
    maxConcurrentRequests: intOption(options.maxConcurrentRequests, 256),
    onlineWindowMs: intOption(options.onlineWindowMs, ONLINE_WINDOW_MS),
  };

  const agentDigest = sha256(agentToken);
  const appDigest = sha256(appToken);

  let loopbackServer = null;
  let publicServer = null;
  let started = false;
  let closing = false;
  let closePromise = null;
  let actualLoopbackPort = null;
  let actualPublicPort = null;
  let lastAgentTakeAt = 0;
  let catalog = { defaultModel: '', models: [], updatedAt: '' };

  const tasks = new Map();
  const queue = [];
  const waiters = [];

  function cloneCatalog() {
    return {
      defaultModel: catalog.defaultModel,
      models: catalog.models.map(entry => ({
        id: entry.id,
        label: entry.label,
        group: entry.group,
        tags: entry.tags.slice(),
      })),
      updatedAt: catalog.updatedAt,
    };
  }

  function checkBearer(req, expectedDigest) {
    const header = req.headers.authorization;
    let token = '';
    let wellFormed = false;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      token = header.slice(7);
      wellFormed = token.length > 0;
    }
    const digest = sha256(token);
    const match = timingSafeEqual(digest, expectedDigest);
    return match && wellFormed;
  }

  function removeFromQueue(task) {
    const index = queue.indexOf(task);
    if (index !== -1) queue.splice(index, 1);
  }

  function cancelTask(task) {
    if (!task || task.state === 'done' || task.state === 'expired' || task.state === 'cancelled') {
      return;
    }
    task.state = 'cancelled';
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    tasks.delete(task.id);
    removeFromQueue(task);
  }

  function expireTask(task) {
    if (!task || task.state === 'done' || task.state === 'expired' || task.state === 'cancelled') {
      return;
    }
    task.state = 'expired';
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    tasks.delete(task.id);
    removeFromQueue(task);
    sendError(task.res, 504, 'gateway timeout', 'timeout_error');
  }

  function takeQueuedTask() {
    while (queue.length > 0) {
      const task = queue.shift();
      if (task.state !== 'pending') continue;
      if (Date.now() >= task.deadlineAt) {
        expireTask(task);
        continue;
      }
      return task;
    }
    return null;
  }

  function deliverTask(task, res) {
    if (!task || task.state !== 'pending') return;
    if (Date.now() >= task.deadlineAt) {
      expireTask(task);
      return;
    }
    task.state = 'delivered';
    task.deliveredAt = Date.now();
    const payload = {
      id: task.id,
      session: task.session,
      messages: task.messages,
    };
    if (task.wbModel !== undefined && task.wbModel !== null && task.wbModel !== '') {
      payload.wb_model = task.wbModel;
    }
    if (task.wbReasoning !== undefined && task.wbReasoning !== null && task.wbReasoning !== '') {
      payload.wb_reasoning = task.wbReasoning;
    }
    if (task.wbCapability && task.wbCapability !== 'restricted') {
      payload.wb_capability = task.wbCapability;
    }
    const ok = sendJson(res, 200, payload);
    if (!ok) {
      task.state = 'cancelled';
      if (task.timer) {
        clearTimeout(task.timer);
        task.timer = null;
      }
      tasks.delete(task.id);
      sendError(task.res, 503, 'delivery failed', 'server_error');
      return;
    }
    dispatch();
  }

  function completeTask(task, text) {
    task.state = 'done';
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    tasks.delete(task.id);
    sendJson(task.res, 200, {
      id: `chatcmpl-${task.id}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'hermes-agent',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: 'stop',
        },
      ],
    });
  }

  function enqueueTask({ session, messages, wbModel, wbReasoning, wbCapability, res }) {
    if (closing) {
      sendError(res, 503, 'shutting down', 'server_error');
      return;
    }
    if (tasks.size >= config.maxTasks || queue.length >= config.maxQueue) {
      sendError(res, 503, 'busy', 'server_error');
      return;
    }

    const timeoutMs = wbCapability === 'learning_generate'
      ? Math.max(config.requestTimeoutMs, 240_000)
      : wbCapability === 'work_assist'
        ? Math.max(config.requestTimeoutMs, 95_000)
        : config.requestTimeoutMs;
    const task = {
      id: randomUUID(),
      session,
      messages,
      wbModel,
      wbReasoning,
      wbCapability,
      res,
      state: 'pending',
      deadlineAt: Date.now() + timeoutMs,
      deliveredAt: 0,
      timer: null,
    };
    task.timer = setTimeout(() => expireTask(task), timeoutMs);
    tasks.set(task.id, task);
    queue.push(task);
    res.on('close', () => {
      if (task.state !== 'done' && task.state !== 'expired' && task.state !== 'cancelled') {
        cancelTask(task);
      }
    });
    dispatch();
  }

  function cleanupWaiter(waiter) {
    if (!waiter) return;
    waiter.done = true;
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.onClose) {
      waiter.res.removeListener('close', waiter.onClose);
      waiter.onClose = null;
    }
  }

  function nextLiveWaiter() {
    while (waiters.length > 0) {
      const waiter = waiters[0];
      if (waiter.done || waiter.res.destroyed || waiter.res.writableEnded) {
        waiters.shift();
        cleanupWaiter(waiter);
        continue;
      }
      return waiter;
    }
    return null;
  }

  function dispatch() {
    while (true) {
      const waiter = nextLiveWaiter();
      if (!waiter) break;
      const task = takeQueuedTask();
      if (!task) break;
      waiters.shift();
      cleanupWaiter(waiter);
      deliverTask(task, waiter.res);
    }
  }

  function registerWaiter(res) {
    if (waiters.length >= config.maxWaiters) {
      sendError(res, 503, 'busy', 'server_error');
      return false;
    }
    const waiter = {
      res,
      done: false,
      timer: null,
      onClose: null,
    };
    waiter.timer = setTimeout(() => {
      if (waiter.done) return;
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      cleanupWaiter(waiter);
      sendEmpty(res, 204);
    }, config.takeTimeoutMs);
    waiter.onClose = () => {
      if (waiter.done) return;
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      cleanupWaiter(waiter);
    };
    res.on('close', waiter.onClose);
    waiters.push(waiter);
    dispatch();
    return true;
  }

  async function handleLoopback(req, res) {
    const path = pathOnly(req.url);
    if (path !== '/v1/chat/completions' && path !== '/catalog') {
      sendError(res, 404, 'not found');
      return;
    }
    if (path === '/catalog') {
      if (req.method !== 'GET') {
        sendError(res, 405, 'method not allowed', 'invalid_request_error', { Allow: 'GET' });
        return;
      }
      if (!checkBearer(req, appDigest)) {
        sendError(res, 401, 'unauthorized', 'authentication_error');
        return;
      }
      sendJson(res, 200, cloneCatalog());
      return;
    }
    if (req.method !== 'POST') {
      sendError(res, 405, 'method not allowed', 'invalid_request_error', { Allow: 'POST' });
      return;
    }
    if (!checkBearer(req, appDigest)) {
      sendError(res, 401, 'unauthorized', 'authentication_error');
      return;
    }
    const session = req.headers['x-hermes-session-key'];
    if (typeof session !== 'string' || !SESSION_KEY_RE.test(session)) {
      sendError(res, 400, 'invalid session key');
      return;
    }
    if (tasks.size >= config.maxTasks || queue.length >= config.maxQueue) {
      sendError(res, 503, 'busy', 'server_error');
      return;
    }

    const bodyResult = await readJsonBody(req, config.maxBodyBytes, config.bodyTimeoutMs);
    if (!bodyResult.ok) {
      sendError(res, bodyResult.status, bodyErrorStatus(bodyResult.status));
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (closing) {
      sendError(res, 503, 'shutting down', 'server_error');
      return;
    }
    if (tasks.size >= config.maxTasks || queue.length >= config.maxQueue) {
      sendError(res, 503, 'busy', 'server_error');
      return;
    }

    const parsed = validateChatPayload(bodyResult.value, config);
    if (!parsed) {
      sendError(res, 400, 'invalid request');
      return;
    }

    enqueueTask({
      session,
      messages: parsed.messages,
      wbModel: parsed.wbModel,
      wbReasoning: parsed.wbReasoning,
      wbCapability: parsed.wbCapability,
      res,
    });
  }

  async function handleTake(req, res) {
    const bodyResult = await readJsonBody(req, config.maxBodyBytes, config.bodyTimeoutMs);
    if (!bodyResult.ok) {
      sendError(res, bodyResult.status, bodyErrorStatus(bodyResult.status));
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (!isPlainObject(bodyResult.value) || Object.keys(bodyResult.value).length !== 0) {
      sendError(res, 400, 'invalid request');
      return;
    }
    if (closing) {
      sendError(res, 503, 'shutting down', 'server_error');
      return;
    }
    const task = takeQueuedTask();
    if (task) {
      lastAgentTakeAt = Date.now();
      deliverTask(task, res);
      return;
    }
    if (registerWaiter(res)) {
      lastAgentTakeAt = Date.now();
    }
  }

  async function handleReply(req, res) {
    const bodyResult = await readJsonBody(req, config.maxBodyBytes, config.bodyTimeoutMs);
    if (!bodyResult.ok) {
      sendError(res, bodyResult.status, bodyErrorStatus(bodyResult.status));
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (closing) {
      sendError(res, 503, 'shutting down', 'server_error');
      return;
    }
    const body = bodyResult.value;
    if (!isPlainObject(body)) {
      sendError(res, 400, 'invalid request');
      return;
    }
    const { id, session, text } = body;
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      sendError(res, 400, 'invalid request');
      return;
    }
    if (typeof session !== 'string' || !SESSION_KEY_RE.test(session)) {
      sendError(res, 400, 'invalid request');
      return;
    }
    if (typeof text !== 'string' || text.length > config.maxReplyChars) {
      sendError(res, 400, 'invalid request');
      return;
    }

    const task = tasks.get(id);
    if (!task) {
      sendError(res, 404, 'task not found');
      return;
    }
    if (!safeEqualText(task.session, session)) {
      sendError(res, 409, 'session mismatch');
      return;
    }
    if (task.state !== 'delivered') {
      sendError(res, 409, 'task not delivered');
      return;
    }
    if (Date.now() >= task.deadlineAt) {
      expireTask(task);
      sendError(res, 409, 'task expired');
      return;
    }

    completeTask(task, text);
    sendJson(res, 200, { ok: true });
  }

  async function handleCatalog(req, res) {
    const bodyResult = await readJsonBody(req, config.maxBodyBytes, config.bodyTimeoutMs);
    if (!bodyResult.ok) {
      sendError(res, bodyResult.status, bodyErrorStatus(bodyResult.status));
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (closing) {
      sendError(res, 503, 'shutting down', 'server_error');
      return;
    }
    const normalized = validateCatalogPayload(bodyResult.value);
    if (!normalized) {
      sendError(res, 400, 'invalid request');
      return;
    }
    catalog = {
      defaultModel: normalized.defaultModel,
      models: normalized.models,
      updatedAt: new Date().toISOString(),
    };
    sendJson(res, 200, { ok: true, ...cloneCatalog() });
  }

  async function handlePublic(req, res) {
    const path = pathOnly(req.url);
    if (path !== '/take' && path !== '/reply' && path !== '/catalog') {
      sendError(res, 404, 'not found');
      return;
    }
    if (req.method !== 'POST') {
      sendError(res, 405, 'method not allowed', 'invalid_request_error', { Allow: 'POST' });
      return;
    }
    if (!checkBearer(req, agentDigest)) {
      sendError(res, 401, 'unauthorized', 'authentication_error');
      return;
    }
    if (path === '/take') {
      await handleTake(req, res);
    } else if (path === '/reply') {
      await handleReply(req, res);
    } else {
      await handleCatalog(req, res);
    }
  }

  function createLimitedServer(handler) {
    let active = 0;
    const server = http.createServer((req, res) => {
      if (closing) {
        sendError(res, 503, 'shutting down', 'server_error');
        return;
      }
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active -= 1;
      };
      res.on('close', release);
      req.on('error', () => {});
      if (active > config.maxConcurrentRequests) {
        sendError(res, 503, 'busy', 'server_error');
        return;
      }
      Promise.resolve(handler(req, res)).catch(() => {
        sendError(res, 500, 'internal error', 'server_error');
      });
    });
    server.on('clientError', (_err, socket) => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
    server.on('error', () => {});
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;
    server.requestTimeout =
      Math.max(config.requestTimeoutMs, 240_000, config.takeTimeoutMs, config.bodyTimeoutMs) + 15_000;
    server.maxHeadersCount = 100;
    return server;
  }

  function listen(server, port, host) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(port, host);
    });
  }

  const api = {
    get loopbackUrl() {
      return actualLoopbackPort === null ? null : `http://127.0.0.1:${actualLoopbackPort}`;
    },
    get publicUrl() {
      return actualPublicPort === null ? null : `http://127.0.0.1:${actualPublicPort}`;
    },
    get loopbackPort() {
      return actualLoopbackPort;
    },
    get publicPort() {
      return actualPublicPort;
    },
    isOnline() {
      if (!started || closing || lastAgentTakeAt === 0) return false;
      const elapsed = Date.now() - lastAgentTakeAt;
      if (elapsed >= 0 && elapsed <= config.onlineWindowMs) return true;
      for (const task of tasks.values()) {
        if (task.state === 'delivered' && Date.now() < task.deadlineAt) return true;
      }
      return false;
    },
    getCatalog() {
      return cloneCatalog();
    },
    async start() {
      if (closing) throw new Error('relay: closed');
      if (started) return api;
      const loopback = createLimitedServer(handleLoopback);
      const pub = createLimitedServer(handlePublic);
      loopbackServer = loopback;
      publicServer = pub;
      try {
        await listen(loopback, config.loopbackPort, config.loopbackHost);
        await listen(pub, config.publicPort, config.publicHost);
      } catch (err) {
        try {
          loopback.close();
        } catch {
          // ignore
        }
        try {
          pub.close();
        } catch {
          // ignore
        }
        loopbackServer = null;
        publicServer = null;
        throw err;
      }
      actualLoopbackPort = loopback.address().port;
      actualPublicPort = pub.address().port;
      started = true;
      liveRelays.add(api);
      return api;
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        for (const task of [...tasks.values()]) {
          if (task.state === 'pending' || task.state === 'delivered') {
            task.state = 'cancelled';
            if (task.timer) {
              clearTimeout(task.timer);
              task.timer = null;
            }
            tasks.delete(task.id);
            removeFromQueue(task);
            sendError(task.res, 503, 'shutting down', 'server_error');
          }
        }
        tasks.clear();
        queue.length = 0;
        for (const waiter of waiters.splice(0)) {
          cleanupWaiter(waiter);
          sendError(waiter.res, 503, 'shutting down', 'server_error');
        }
        const servers = [loopbackServer, publicServer].filter(Boolean);
        await Promise.all(
          servers.map(
            (server) =>
              new Promise((resolve) => {
                if (!server.listening) {
                  resolve();
                  return;
                }
                server.close(() => resolve());
                server.closeIdleConnections?.();
                const timer = setTimeout(() => {
                  try {
                    server.closeAllConnections?.();
                  } catch {
                    // ignore
                  }
                }, 25);
                timer.unref?.();
              }),
          ),
        );
        loopbackServer = null;
        publicServer = null;
        started = false;
        lastAgentTakeAt = 0;
        liveRelays.delete(api);
      })();
      return closePromise;
    },
  };

  return api;
}

export function isRelayOnline() {
  if (liveRelays.size === 0) return null;
  for (const relay of liveRelays) {
    if (relay.isOnline()) return true;
  }
  return false;
}

export function getRelayCatalog() {
  let best = { defaultModel: '', models: [], updatedAt: '' };
  for (const relay of liveRelays) {
    let current;
    try {
      current = relay.getCatalog();
    } catch {
      continue;
    }
    if (!current) continue;
    if (current.updatedAt && (!best.updatedAt || current.updatedAt > best.updatedAt)) {
      best = current;
    } else if (!best.updatedAt && current.models.length > 0 && best.models.length === 0) {
      best = current;
    }
  }
  return {
    defaultModel: best.defaultModel,
    models: best.models.map(entry => ({
      id: entry.id,
      label: entry.label,
      group: entry.group,
      tags: Array.isArray(entry.tags) ? entry.tags.slice() : [],
    })),
    updatedAt: best.updatedAt,
  };
}

if (process.env.WB_RELAY_DIR) {
  try {
    const keys = configureFromEnv(process.env);
    const relay = createRelay({ agentToken: keys.agent, appToken: keys.app });
    await relay.start();
  } catch {
    process.stderr.write('relay: startup failed\n');
    process.exit(1);
  }
}
