#!/usr/bin/env node
/**
 * Independent Personal Workbench V3 relay worker (Node 22 built-ins only).
 *
 * Protocol 1.1: registers agent/capabilities/instanceId, renews catalog, polls /take,
 * sends /heartbeat while working, aborts on cancel, replies with text or sanitized error.
 * Supports chat, article Q&A, and daily-learning single-card generation (model timeout
 * below the server 60s deadline). Declares only text capability; no host memory/docs.
 * Relay credentials and model credentials are kept in separate requests and never logged.
 */
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const WORKER_VERSION = '0.4.2';
export const INSTANCE_ID_RE = /^[A-Za-z0-9._-]{16,64}$/;

export class ConfigError extends Error {}
class ModelError extends Error {
  constructor(safeMessage) {
    super(safeMessage);
    this.safeMessage = safeMessage;
  }
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInt(value, fallback, min = 1) {
  const n = Number(clean(value));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.floor(n));
}

function normalizeHttpUrl(value, name) {
  const text = clean(value);
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
    return text.replace(/\/+$/, '');
  } catch {
    throw new ConfigError(`invalid URL in ${name}`);
  }
}

export function loadConfig(env = process.env) {
  const relayRaw = clean(env.WB_RELAY_BASE_URL);
  const relayToken = clean(env.WB_AGENT_KEY) || clean(env.WB_RELAY_AGENT_TOKEN);
  const modelBaseRaw = clean(env.WB_MODEL_BASE_URL);
  const model = clean(env.WB_MODEL);
  const learningModel = clean(env.WB_LEARNING_MODEL);
  const missing = [];
  if (!relayRaw) missing.push('WB_RELAY_BASE_URL');
  if (!relayToken) missing.push('WB_AGENT_KEY or WB_RELAY_AGENT_TOKEN');
  if (!modelBaseRaw) missing.push('WB_MODEL_BASE_URL');
  if (!model) missing.push('WB_MODEL');
  if (missing.length > 0) throw new ConfigError(`missing required environment: ${missing.join(', ')}`);

  const relayBaseUrl = normalizeHttpUrl(relayRaw, 'WB_RELAY_BASE_URL');
  const modelBaseUrl = normalizeHttpUrl(modelBaseRaw, 'WB_MODEL_BASE_URL');
  const requestedInstance = clean(env.WB_AGENT_INSTANCE_ID);
  if (requestedInstance && !INSTANCE_ID_RE.test(requestedInstance)) {
    throw new ConfigError('WB_AGENT_INSTANCE_ID must be 16-64 chars of A-Z a-z 0-9 . _ -');
  }
  const backoffBaseMs = positiveInt(env.WB_AGENT_BACKOFF_BASE_MS, 500, 10);
  return {
    relayBaseUrl,
    relayToken,
    modelBaseUrl,
    modelKey: clean(env.WB_MODEL_KEY),
    model,
    learningModel,
    models: [...new Set([model, learningModel].filter(Boolean))],
    agentName: clean(env.WB_AGENT_NAME) || 'workbench-agent',
    agentDisplayName: clean(env.WB_AGENT_DISPLAY_NAME) || '个人 Agent',
    driver: clean(env.WB_AGENT_DRIVER) || 'openai-compat',
    host: clean(env.WB_AGENT_HOST),
    instanceId: requestedInstance || `wb-agent-${randomBytes(8).toString('hex')}`,
    catalogIntervalMs: positiveInt(env.WB_AGENT_CATALOG_INTERVAL_MS, 20_000, 50),
    heartbeatIntervalMs: positiveInt(env.WB_AGENT_HEARTBEAT_INTERVAL_MS, 10_000, 50),
    taskTimeoutMs: positiveInt(env.WB_AGENT_TASK_TIMEOUT_MS, 120_000, 50),
    learningTimeoutMs: Math.min(
      55_000,
      positiveInt(env.WB_AGENT_LEARNING_TIMEOUT_MS, 55_000, 50)
    ),
    pollWaitMs: Math.min(20_000, positiveInt(env.WB_AGENT_POLL_WAIT_MS, 15_000, 1)),
    relayRequestTimeoutMs: positiveInt(env.WB_AGENT_RELAY_TIMEOUT_MS, 15_000, 100),
    backoffBaseMs,
    backoffMaxMs: Math.max(backoffBaseMs, positiveInt(env.WB_AGENT_BACKOFF_MAX_MS, 10_000, 10)),
    healthFile: clean(env.WB_AGENT_HEALTH_FILE),
  };
}

export function sanitizeErrorText(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._:/+-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|wba)[_-][A-Za-z0-9._-]+/g, '[redacted]')
    .replace(/\bhttps?:\/\/[^\s]+/gi, '[link]')
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|opt|etc|root|private)\/)[^\s'"]+/g, '[path]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export function extractModelText(data) {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const content = choice?.message?.content ?? choice?.text ?? data?.output_text ?? '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        return part && typeof part.text === 'string' ? part.text : '';
      })
      .join('');
  }
  return '';
}

export function buildCatalogPayload(config) {
  return {
    defaultModel: config.model,
    models: config.models.map((id) => ({ id, label: id, group: 'agent-worker' })),
    agent: {
      name: config.agentName,
      agentDisplayName: config.agentDisplayName,
      driver: config.driver,
      version: WORKER_VERSION,
      ...(config.host ? { host: config.host } : {}),
      protocolVersion: '1.1',
      instanceId: config.instanceId,
      capabilities: { memory: false, hostDocs: false, structuredOutput: false },
    },
  };
}

function defaultLog(message) {
  console.error(`[agent-worker] ${message}`);
}

function safeReason(err) {
  if (!err) return 'unknown';
  if (err instanceof ModelError) return 'model_error';
  if (err instanceof Error) {
    if (err.name === 'AbortError') return 'aborted';
    if (/^relay_status_\d+/.test(err.message)) return err.message;
    const code = err.code ?? err.cause?.code;
    if (typeof code === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(code)) return code;
    return err.name || 'error';
  }
  return 'error';
}

function sleep(ms, signal) {
  return new Promise((resolveSleep, rejectSleep) => {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      rejectSleep(err);
      return;
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const timer = setTimeout(() => {
      cleanup();
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      const err = new Error('aborted');
      err.name = 'AbortError';
      rejectSleep(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function relayFetch(config, path, options = {}) {
  const { method = 'POST', body, signal, timeoutMs = config.relayRequestTimeoutMs } = options;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(`${config.relayBaseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.relayToken}`,
        'content-type': 'application/json',
        'x-wb-instance': config.instanceId,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    return { status: res.status, ok: res.ok, body: parsed };
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error('relay_timeout');
      timeoutErr.code = 'relay_timeout';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function clearHealthFile(config) {
  if (!config.healthFile) return;
  try {
    rmSync(config.healthFile, { force: true });
  } catch {
    // best-effort marker cleanup; healthcheck will report missing
  }
}

function recordHealthy(config) {
  if (!config.healthFile) return;
  try {
    writeFileSync(config.healthFile, String(Date.now()), { mode: 0o600 });
  } catch {
    // best-effort marker update; healthcheck will report stale
  }
}

function hasOwnModelField(task, key) {
  return Object.prototype.hasOwnProperty.call(task, key) && task[key] !== undefined;
}

function resolveTaskModel(task, config) {
  const snakePresent = hasOwnModelField(task, 'wb_model');
  const camelPresent = hasOwnModelField(task, 'wbModel');
  if (!snakePresent && !camelPresent) return config.model;
  if (snakePresent && (typeof task.wb_model !== 'string' || !task.wb_model.trim())) {
    throw new ModelError('任务模型配置无效');
  }
  if (camelPresent && (typeof task.wbModel !== 'string' || !task.wbModel.trim())) {
    throw new ModelError('任务模型配置无效');
  }
  const snake = snakePresent ? task.wb_model.trim() : '';
  const camel = camelPresent ? task.wbModel.trim() : '';
  if (snakePresent && camelPresent && snake !== camel) {
    throw new ModelError('任务模型配置无效');
  }
  return snake || camel;
}

async function pushCatalog(config, signal) {
  const res = await relayFetch(config, '/catalog', { body: buildCatalogPayload(config), signal });
  if (res.status !== 200) {
    const code =
      typeof res.body?.code === 'string' && /^[a-z0-9_]+$/i.test(res.body.code)
        ? ` code=${res.body.code}`
        : '';
    const err = new Error(`relay_status_${res.status}${code}`);
    err.relayStatus = res.status;
    throw err;
  }
  recordHealthy(config);
  return res.body;
}

function normalizeMessages(raw) {
  if (!Array.isArray(raw)) throw new ModelError('任务消息无效');
  const out = [];
  for (const message of raw) {
    if (!message || typeof message !== 'object') continue;
    const role = message.role;
    if (role !== 'system' && role !== 'user' && role !== 'assistant') continue;
    if (typeof message.content === 'string') {
      out.push({ role, content: message.content });
      continue;
    }
    if (Array.isArray(message.content)) {
      const parts = [];
      for (const part of message.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          parts.push({ type: 'text', text: part.text });
        } else if (
          part.type === 'image_url' &&
          part.image_url &&
          typeof part.image_url.url === 'string'
        ) {
          parts.push({ type: 'image_url', image_url: { url: part.image_url.url } });
        }
      }
      if (parts.length > 0) out.push({ role, content: parts });
    }
  }
  if (out.length === 0) throw new ModelError('任务消息为空');
  return out;
}

function chatCompletionsUrl(baseUrl) {
  return /\/chat\/completions$/.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
}

async function callModel(config, messages, model, signal) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (config.modelKey) headers.authorization = `Bearer ${config.modelKey}`;
  let res;
  try {
    res = await fetch(chatCompletionsUrl(config.modelBaseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages, stream: false }),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ModelError('模型服务连接失败');
  }
  if (!res.ok) {
    try {
      await res.body?.cancel?.();
    } catch {
      // ignore
    }
    throw new ModelError(`模型服务请求失败（HTTP ${res.status}）`);
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ModelError('模型返回格式无效');
  }
  const text = extractModelText(data);
  if (!text.trim()) throw new ModelError('模型返回空响应');
  return text;
}

async function processTask(config, task, { signal, log }) {
  const taskId = String(task.id);
  const session = String(task.session);
  const capability = task.wb_capability ?? task.wbCapability ?? task.capabilityMode ?? 'restricted';
  const isLearning = capability === 'learning_generate';
  const timeoutMs = isLearning ? config.learningTimeoutMs : config.taskTimeoutMs;

  const controller = new AbortController();
  let cancelled = false;
  let timedOut = false;
  let stopped = false;
  const heartbeatController = new AbortController();
  const stopHeartbeat = () => {
    try {
      heartbeatController.abort();
    } catch {
      // ignore
    }
  };
  const onParentAbort = () => {
    stopped = true;
    controller.abort();
    stopHeartbeat();
  };
  if (signal) {
    if (signal.aborted) {
      stopped = true;
      controller.abort();
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const startedAt = Date.now();
  const heartbeatLoop = (async () => {
    let first = true;
    while (!heartbeatController.signal.aborted && !controller.signal.aborted) {
      if (!first) {
        try {
          await sleep(config.heartbeatIntervalMs, heartbeatController.signal);
        } catch {
          return;
        }
      }
      first = false;
      if (heartbeatController.signal.aborted || controller.signal.aborted) return;
      try {
        const res = await relayFetch(config, '/heartbeat', {
          body: { id: taskId, session, stage: 'thinking', elapsedMs: Date.now() - startedAt },
          signal: heartbeatController.signal,
        });
        if (heartbeatController.signal.aborted || controller.signal.aborted) return;
        if (res.status === 200 && res.body?.cancel === true) {
          cancelled = true;
          controller.abort();
          stopHeartbeat();
          return;
        }
        if (res.status === 401 || res.status === 404 || res.status === 409) {
          cancelled = true;
          controller.abort();
          stopHeartbeat();
          return;
        }
        if (res.status !== 200) {
          try {
            await sleep(Math.min(config.heartbeatIntervalMs, 2000), heartbeatController.signal);
          } catch {
            return;
          }
        }
      } catch {
        if (heartbeatController.signal.aborted || controller.signal.aborted) return;
        try {
          await sleep(Math.min(config.heartbeatIntervalMs, 2000), heartbeatController.signal);
        } catch {
          return;
        }
      }
    }
  })();

  let reply = null;
  try {
    const model = resolveTaskModel(task, config);
    const messages = normalizeMessages(task.messages);
    const text = await callModel(config, messages, model, controller.signal);
    if (!cancelled && !stopped) reply = { id: taskId, session, text };
  } catch (err) {
    if (cancelled || stopped) {
      reply = null;
    } else if (timedOut) {
      reply = { id: taskId, session, error: '模型请求超时' };
    } else if (err instanceof ModelError) {
      reply = { id: taskId, session, error: sanitizeErrorText(err.safeMessage) || '模型服务请求失败' };
    } else {
      reply = { id: taskId, session, error: '模型服务连接失败' };
    }
  } finally {
    clearTimeout(timer);
    stopHeartbeat();
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
  await heartbeatLoop.catch(() => {});
  if (cancelled) {
    log('task cancelled');
    return;
  }
  if (stopped || !reply) return;
  try {
    const res = await relayFetch(config, '/reply', { body: reply });
    if (res.status === 200) log(reply.error ? 'task error replied' : 'task replied');
    else log(`reply rejected: status=${res.status}`);
  } catch (err) {
    log(`reply failed: ${safeReason(err)}`);
  }
}

export async function runWorker(config, options = {}) {
  const log = options.log ?? defaultLog;
  const externalSignal = options.signal;
  clearHealthFile(config);
  const root = new AbortController();
  const onExternalAbort = () => root.abort();
  if (externalSignal) {
    if (externalSignal.aborted) root.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const stopped = () => root.signal.aborted;
  let registered = false;
  let catalogRetry = config.backoffBaseMs;
  while (!stopped()) {
    try {
      await pushCatalog(config, root.signal);
      registered = true;
      log('registered protocol=1.1');
      break;
    } catch (err) {
      if (stopped()) break;
      log(`catalog failed: ${safeReason(err)}`);
      try {
        await sleep(catalogRetry, root.signal);
      } catch {
        break;
      }
      catalogRetry = Math.min(config.backoffMaxMs, catalogRetry * 2);
    }
  }

  let failureDelay = config.backoffBaseMs;
  const renewalTask = (async () => {
    let renewalDelay = config.catalogIntervalMs;
    while (!stopped()) {
      try {
        await sleep(renewalDelay, root.signal);
      } catch {
        return;
      }
      if (stopped()) return;
      try {
        await pushCatalog(config, root.signal);
        failureDelay = config.backoffBaseMs;
        renewalDelay = config.catalogIntervalMs;
      } catch (err) {
        if (stopped()) return;
        log(`catalog renewal failed: ${safeReason(err)}`);
        renewalDelay = failureDelay;
        failureDelay = Math.min(config.backoffMaxMs, failureDelay * 2);
      }
    }
  })();

  let takeRetry = config.backoffBaseMs;
  while (!stopped()) {
    let res;
    try {
      res = await relayFetch(config, `/take?waitMs=${config.pollWaitMs}`, {
        signal: root.signal,
        timeoutMs: Math.max(config.relayRequestTimeoutMs, config.pollWaitMs + 5000),
      });
    } catch (err) {
      if (stopped()) break;
      log(`take failed: ${safeReason(err)}`);
      try {
        await sleep(takeRetry, root.signal);
      } catch {
        break;
      }
      takeRetry = Math.min(config.backoffMaxMs, takeRetry * 2);
      continue;
    }
    if (stopped()) break;
    if (res.status === 204 || (res.status === 200 && (!res.body || typeof res.body !== 'object'))) {
      takeRetry = config.backoffBaseMs;
      continue;
    }
    if (
      res.status === 200 &&
      typeof res.body.id === 'string' &&
      typeof res.body.session === 'string'
    ) {
      takeRetry = config.backoffBaseMs;
      await processTask(config, res.body, { signal: root.signal, log });
      continue;
    }
    if (res.status === 409) {
      log('take rejected: instance_mismatch');
      let retry = config.backoffBaseMs;
      while (!stopped()) {
        try {
          await pushCatalog(config, root.signal);
          log('re-registered protocol=1.1');
          break;
        } catch (err) {
          if (stopped()) break;
          log(`catalog failed: ${safeReason(err)}`);
          try {
            await sleep(retry, root.signal);
          } catch {
            break;
          }
          retry = Math.min(config.backoffMaxMs, retry * 2);
        }
      }
      continue;
    }
    log(`take rejected: status=${res.status}`);
    try {
      await sleep(takeRetry, root.signal);
    } catch {
      break;
    }
    takeRetry = Math.min(config.backoffMaxMs, takeRetry * 2);
  }

  root.abort();
  await Promise.allSettled([renewalTask]);
  if (registered) {
    try {
      await relayFetch(config, '/catalog', { body: { agent: null }, timeoutMs: 2000 });
    } catch {
      // best-effort lease release on shutdown
    }
  }
  if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  log('stopped');
}

async function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`[agent-worker] ${err.message}`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  // Cross-platform graceful stop channel for child_process tests on Windows (no POSIX signals).
  const onIpcMessage = (message) => { if (message === 'stop') stop(); };
  if (typeof process.send === 'function') process.on('message', onIpcMessage);
  try {
    await runWorker(config, { signal: controller.signal });
  } catch (err) {
    console.error(`[agent-worker] fatal: ${safeReason(err)}`);
    process.exitCode = 1;
  } finally {
    process.removeListener('message', onIpcMessage);
    if (typeof process.disconnect === 'function' && process.connected) process.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[agent-worker] fatal: ${safeReason(err)}`);
    process.exit(1);
  });
}
