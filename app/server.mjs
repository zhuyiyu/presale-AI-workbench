import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Documents } from './documents.mjs';
import { createAiSettings } from './ai-settings.mjs';
import { createNewsService } from '../plugins/news-reader/news.mjs';
import { createLearning } from './learning.mjs';
import { hasAction, listActions, runPersistedAction } from './actions.mjs';
import { MAX_TOKEN_LENGTH, SESSION_COOKIE, makeGuard, startOps } from './operations.mjs';
import { getRelayCatalog, isRelayOnline } from './relay.mjs';
import { validateStages, stateView } from './stages.mjs';
import {
  applyImport,
  buildExportBundle,
  computeRiskSentinel,
  createAgentService,
  dateKey,
  previewImport,
} from './v22-services.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEFAULT_PORT = 8080;
const DEFAULT_DATA_DIR = resolve(__dirname, '..', 'data');
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_EXTRA_BODY_BYTES = 5 * 1024 * 1024;
const parseHostSet = (raw, defaults = []) => {
  const items = String(raw || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  return new Set(items.length ? items : defaults);
};
const allowedHosts = () => parseHostSet(process.env.WB_ALLOWED_HOSTS, ['localhost', '127.0.0.1']);
const httpsOnlyHosts = () => parseHostSet(process.env.WB_HTTPS_ONLY_HOSTS);
const secureHosts = () => parseHostSet(process.env.WB_SECURE_HOSTS);
function isNewsPluginEnabled(env = process.env) {
  const flag = String(env.WB_ENABLE_NEWS || '').trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  if (flag === '0' || flag === 'false') return false;
  return typeof env.NEWS_DIR === 'string' && env.NEWS_DIR.trim() !== '';
}
const PUBLIC_LOGIN_PATHS = new Set(['/login', '/login.css', '/login.js']);
const STATIC_FILES = new Map([
  ['index.html', { type: 'text/html; charset=utf-8' }],
  ['catalog.js', { type: 'text/javascript; charset=utf-8' }],
  ['app.js', { type: 'text/javascript; charset=utf-8' }],
  ['picker.js', { type: 'text/javascript; charset=utf-8' }],
  ['picker.css', { type: 'text/css; charset=utf-8' }],
  ['style.css', { type: 'text/css; charset=utf-8' }],
  ['apps.js', { type: 'text/javascript; charset=utf-8' }],
  ['markdown.js', { type: 'text/javascript; charset=utf-8' }],
  ['extras.js', { type: 'text/javascript; charset=utf-8' }],
  ['news.js', { type: 'text/javascript; charset=utf-8' }],
  ['learning.js', { type: 'text/javascript; charset=utf-8' }],
  ['news.css', { type: 'text/css; charset=utf-8' }],
  ['settings.js', { type: 'text/javascript; charset=utf-8' }],
  ['login.html', { type: 'text/html; charset=utf-8' }],
  ['login.css', { type: 'text/css; charset=utf-8' }],
  ['login.js', { type: 'text/javascript; charset=utf-8' }],
]);
const STATE_COLLECTIONS = ['projects', 'tasks', 'notes', 'events', 'inbox'];

class HttpError extends Error {
  constructor(status, message, code = 'invalid_request') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(status, message, code) {
  throw new HttpError(status, message, code);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function emptyState(revision = 0) {
  return {
    revision,
    projects: [],
    tasks: [],
    notes: [],
    events: [],
    inbox: [],
    settings: {},
  };
}

function normalizeState(input) {
  const state = emptyState(input && Number.isSafeInteger(input.revision) ? input.revision : 0);
  for (const key of STATE_COLLECTIONS) {
    const value = input && input[key] !== undefined ? input[key] : [];
    if (!Array.isArray(value)) fail(400, `${key} must be an array`);
    if (!value.every(isPlainObject)) fail(400, `${key} items must be objects`);
    state[key] = value;
  }
  const settings = input && input.settings !== undefined ? input.settings : {};
  if (!isPlainObject(settings)) fail(400, 'settings must be an object');
  state.settings = settings;
  return state;
}

function parseHostHeader(header) {
  if (typeof header !== 'string') return null;
  const host = header.trim().toLowerCase();
  if (!host) return null;
  let hostname = host;
  if (host.startsWith('[')) return null;
  const colon = host.indexOf(':');
  if (colon !== -1) {
    const second = host.indexOf(':', colon + 1);
    if (second !== -1) return null;
    hostname = host.slice(0, colon);
    const port = host.slice(colon + 1);
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
  }
  return allowedHosts().has(hostname) ? { host, hostname } : null;
}

function isAllowedOrigin(origin, hostInfo) {
  if (typeof origin !== 'string' || origin === 'null') return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const hostname = parsed.hostname.toLowerCase();
  if (!allowedHosts().has(hostname)) return false;
  if (httpsOnlyHosts().has(hostname) && parsed.protocol !== 'https:') return false;
  return parsed.host.toLowerCase() === hostInfo.host;
}

function isSecureHost(hostname) {
  return secureHosts().has(hostname);
}

function sessionCookie(token, hostname, maxAge) {
  const secure = isSecureHost(hostname) ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function readCookie(header, name) {
  if (typeof header !== 'string') return '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

function readRawBody(request, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) {
        const limitLabel = maxBytes >= 1024 * 1024
          ? `${Math.round(maxBytes / (1024 * 1024))} MiB`
          : `${maxBytes} bytes`;
        rejectPromise(new HttpError(413, `request body exceeds ${limitLabel}`, 'payload_too_large'));
      } else {
        resolvePromise(Buffer.concat(chunks));
      }
    });
    request.on('error', error => rejectPromise(error));
    request.on('aborted', () => rejectPromise(new HttpError(400, 'request aborted')));
  });
}

async function readJsonBody(request, { allowEmpty = false, maxBytes = MAX_BODY_BYTES } = {}) {
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !/^application\/json\s*(?:;|$)/i.test(contentType)) {
    fail(415, 'Content-Type must be application/json', 'unsupported_media_type');
  }
  const raw = await readRawBody(request, maxBytes);
  if (raw.length === 0) {
    if (allowEmpty) return null;
    fail(400, 'request body must be valid JSON');
  }
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    fail(400, 'request body must be valid JSON');
  }
}

function setSecurityHeaders(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Pragma', 'no-cache');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  );
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function sendJson(response, status, payload, extraHeaders = {}) {
  if (response.writableEnded) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  response.end(body);
}

function sendEmpty(response, status, extraHeaders = {}) {
  if (response.writableEnded) return;
  response.writeHead(status, extraHeaders);
  response.end();
}

function sendError(response, error, asHead = false) {
  const status = error instanceof HttpError ? error.status : error && Number.isInteger(error.status) ? error.status : 500;
  const code = error instanceof HttpError
    ? error.code
    : error && typeof error.code === 'string' && error.code && status >= 400 && status < 500
      ? error.code
      : status === 409
        ? 'conflict'
        : status >= 400 && status < 500
          ? 'invalid_request'
          : 'internal_error';
  const message = error && error.message ? error.message : 'request failed';
  if (status >= 500) console.error('request failed', error);
  if (asHead) {
    const payload = JSON.stringify({ error: { code, message } });
    return sendEmpty(response, status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
    });
  }
  return sendJson(response, status, { error: { code, message } });
}

function parseBaseRevision(body) {
  const value = body.revision !== undefined ? body.revision : body.baseRevision;
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(400, 'revision must be a non-negative integer');
  }
  return value;
}

function requireId(value, name, { optional = false } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(400, `${name} must be a non-empty string`);
  }
  return value;
}

function findProject(state, projectId) {
  return state.projects.find(project => project && project.id === projectId);
}

function taskProjectId(task) {
  if (!task || typeof task !== 'object') return undefined;
  if (task.projectId !== undefined) return task.projectId;
  if (task.pid !== undefined) return task.pid;
  return undefined;
}

function assertDocumentOwnership(state, projectId, taskId) {
  if (!findProject(state, projectId)) {
    fail(400, 'project does not exist');
  }
  if (taskId) {
    const task = state.tasks.find(item => item && item.id === taskId);
    if (!task) fail(400, 'task does not exist');
    if (taskProjectId(task) !== projectId) {
      fail(400, 'task does not belong to project');
    }
  }
}

function createStateStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  const initial = emptyState(0);
  db.prepare(
    'INSERT OR IGNORE INTO app_state (id, revision, data) VALUES (1, 0, ?)'
  ).run(JSON.stringify(initial));

  function get() {
    const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
    if (!row) fail(503, 'state missing', 'storage_error');
    const parsed = JSON.parse(row.data);
    if (STATE_COLLECTIONS.some(k => !Array.isArray(parsed[k]))) fail(503, 'invalid state', 'storage_error');
    const state = emptyState(Number(row.revision));
    for (const key of STATE_COLLECTIONS) {
      if (Array.isArray(parsed[key])) state[key] = parsed[key];
    }
    if (isPlainObject(parsed.settings)) state.settings = parsed.settings;
    stateView(state);
    state.revision = Number(row.revision);
    return state;
  }

  function getVersion() {
    const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
    if (!row) fail(503, 'state missing', 'storage_error');
    let pendingInboxCount = 0;
    try {
      const parsed = JSON.parse(row.data);
      if (Array.isArray(parsed.inbox)) {
        pendingInboxCount = parsed.inbox.filter(i => i && (!i.status || i.status === 'pending')).length;
      }
    } catch { /* ignore */ }
    return {
      revision: Number(row.revision),
      pendingInboxCount,
      checkedAt: new Date().toISOString(),
    };
  }

  function save(baseRevision, input) {
    const incoming = normalizeState(input);
    try {
      validateStages(incoming.projects);
      stateView(incoming);
    } catch (error) {
      fail(400, error && error.message ? error.message : 'invalid project stage');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
      const current = row ? Number(row.revision) : 0;
      const previous = row && JSON.parse(row.data);
      if (!previous || STATE_COLLECTIONS.some(k => !Array.isArray(previous[k]))) fail(503, 'invalid state', 'storage_error');
      if (current !== baseRevision) {
        fail(409, `State revision conflict: expected ${baseRevision}, current is ${current}`, 'conflict');
      }
      const nextRevision = current + 1;
      incoming.revision = nextRevision;
      db.prepare('UPDATE app_state SET revision = ?, data = ? WHERE id = 1').run(
        nextRevision,
        JSON.stringify(incoming)
      );
      db.exec('COMMIT');
      return incoming;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  return { get, getVersion, save };
}

function resolvePublicDirectory(dir) {
  const localPublic = join(dir, 'public');
  try {
    if (existsSync(localPublic) && statSync(localPublic).isDirectory()) return localPublic;
  } catch { /* fall back to bundled public directory */ }
  return join(__dirname, 'public');
}

async function serveStatic(request, response, url, dir) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
  }
  let name = url.pathname === '/' ? 'index.html' : url.pathname === '/login' ? 'login.html' : undefined;
  if (!name && url.pathname.startsWith('/') && url.pathname.length > 1) {
    name = url.pathname.slice(1);
  }
  if (!name || name.includes('/') || name.includes('\\') || !STATIC_FILES.has(name)) {
    return sendError(response, new HttpError(404, 'not found', 'not_found'));
  }
  const meta = STATIC_FILES.get(name);
  const filePath = join(resolvePublicDirectory(dir), name);
  let content;
  try {
    content = await readFile(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return sendError(response, new HttpError(404, 'not found', 'not_found'));
    }
    throw error;
  }
  response.writeHead(200, {
    'Content-Type': meta.type,
    'Content-Length': content.length,
  });
  if (request.method === 'HEAD') response.end();
  else response.end(content);
}

export function createApp(dir = process.env.DATA_DIR || DEFAULT_DATA_DIR) {
  const authenticated = makeGuard(process.env);
  const dataDir = resolve(dir || DEFAULT_DATA_DIR);
  mkdirSync(dataDir, { recursive: true });
  const databasePath = join(dataDir, 'workdashboard.sqlite');
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const stateStore = createStateStore(db);
  const documents = new Documents(db);
  const agentService = createAgentService({ db, stateStore, documents, env: process.env });
  db.exec('CREATE TABLE IF NOT EXISTS siyuan_heartbeat (id INTEGER PRIMARY KEY CHECK(id=1),report TEXT NOT NULL)');
  const ops = startOps(db, process.env);
  const newsEnabled = isNewsPluginEnabled(process.env);
  const aiSettings = createAiSettings({
    db,
    env: process.env,
    getCatalog: getRelayCatalog,
    isOnline: () => isRelayOnline() === true,
    getNewsStats: () => (newsEnabled && news ? news.getWorkerStats() : null),
  });
  const news = newsEnabled ? createNewsService({ db, dataDir, env: process.env, aiSettings }) : null;
  const learningAsk = news
    ? news.requestHermes
    : async (scopeKey, slotName, messages) => {
      const baseUrl = typeof process.env.HERMES_URL === 'string' ? process.env.HERMES_URL.trim() : '';
      const token = typeof process.env.HERMES_TOKEN === 'string' ? process.env.HERMES_TOKEN.trim() : '';
      if (!baseUrl || !token) throw new HttpError(503, '助手通道暂未连接', 'not_configured');
      const slot = aiSettings.resolveSlot(slotName === 'news' ? 'news' : 'chat', {});
      const body = { model: 'hermes-agent', stream: false, messages };
      if (slot.model) body.wb_model = slot.model;
      if (slot.reasoning) body.wb_reasoning = slot.reasoning;
      const sessionKey = createHash('sha256').update(`wb-learning:${scopeKey}`).digest('hex');
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Hermes-Session-Key': sessionKey,
        },
        redirect: 'error',
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new HttpError(502, '追问未取得有效回复', 'upstream_error');
      const data = await res.json();
      return String(data?.choices?.[0]?.message?.content || '').trim();
    };
  const learning = createLearning({ db, dataDir, ask: learningAsk, projects: () => stateStore.get().projects, aiSettings, env: process.env });
  const newsWorkerEnv = process.env;
  const newsWorkerConfigured = newsEnabled
    && typeof newsWorkerEnv.NEWS_DIR === 'string'
    && newsWorkerEnv.NEWS_DIR.trim() !== ''
    && typeof newsWorkerEnv.HERMES_URL === 'string'
    && newsWorkerEnv.HERMES_URL.trim() !== '';
  const newsWorkerEnabled = newsWorkerEnv.NEWS_WORKER === '1'
    || (newsWorkerEnv.NEWS_WORKER !== '0'
      && (newsWorkerEnv.WB_MODE === 'uat' || newsWorkerEnv.WB_MODE === 'production'));
  if (news && newsWorkerConfigured && newsWorkerEnabled) news.startWorker();
  if (process.env.HERMES_URL && process.env.HERMES_TOKEN && process.env.WB_LEARNING_WORKER !== '0' && (process.env.WB_MODE === 'uat' || process.env.WB_MODE === 'production')) learning.startWorker();

  let closed = false;
  const closeDatabase = () => {
    if (closed) return;
    closed = true;
    try { db.close(); } catch { /* already closed */ }
  };

  const server = createServer(async (request, response) => {
    setSecurityHeaders(response);
    const isHead = request.method === 'HEAD';

    try {
      const hostInfo = parseHostHeader(request.headers.host);
      if (!hostInfo) {
        return sendError(response, new HttpError(403, 'Host is not allowed', 'forbidden'), isHead);
      }
      const origin = request.headers.origin;
      if (origin !== undefined && !isAllowedOrigin(origin, hostInfo)) {
        return sendError(response, new HttpError(403, 'Origin is not allowed', 'forbidden'), isHead);
      }
      if (typeof request.headers['sec-fetch-site'] === 'string' && request.headers['sec-fetch-site'].toLowerCase() === 'cross-site') {
        return sendError(response, new HttpError(403, 'cross-site request is not allowed', 'forbidden'), isHead);
      }

      const url = new URL(request.url || '/', 'http://localhost');
      const pathname = url.pathname;

      if (pathname === '/favicon.ico' && (request.method === 'GET' || request.method === 'HEAD')) {
        return sendEmpty(response, 204);
      }

      if (pathname === '/health') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
        }
        if (isHead) return sendEmpty(response, 200);
        return sendJson(response, 200, { ok: true });
      }

      if (pathname === '/api/login') {
        if (request.method !== 'POST') {
          return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
        }
        if (typeof origin !== 'string' || !isAllowedOrigin(origin, hostInfo)) {
          return sendError(response, new HttpError(403, 'Origin is not allowed', 'forbidden'), isHead);
        }
        const peer = request.socket.remoteAddress || '';
        if (!authenticated.loginAllowed(peer)) {
          return sendError(response, new HttpError(429, 'too many login attempts', 'rate_limited'), isHead);
        }
        const body = await readJsonBody(request);
        if (!isPlainObject(body) || typeof body.token !== 'string' || body.token.length > MAX_TOKEN_LENGTH) {
          fail(400, `token must be a string of at most ${MAX_TOKEN_LENGTH} characters`);
        }
        if (!authenticated.verifyPassword(body.token)) {
          authenticated.recordLoginFailure(peer);
          if (!authenticated.loginAllowed(peer)) {
            return sendError(response, new HttpError(429, 'too many login attempts', 'rate_limited'), isHead);
          }
          return sendError(response, new HttpError(401, 'invalid credentials', 'unauthorized'), isHead);
        }
        authenticated.clearLoginFailures(peer);
        const session = authenticated.createSession(hostInfo.host);
        if (!session) fail(503, 'login is not available', 'login_unavailable');
        response.setHeader('Set-Cookie', sessionCookie(session, hostInfo.hostname, 86400));
        return sendJson(response, 200, { ok: true });
      }

      if (pathname === '/api/logout') {
        if (request.method !== 'POST') {
          return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
        }
        if (typeof origin !== 'string' || !isAllowedOrigin(origin, hostInfo)) {
          return sendError(response, new HttpError(403, 'Origin is not allowed', 'forbidden'), isHead);
        }
        const cookie = readCookie(request.headers.cookie, SESSION_COOKIE);
        if (cookie) authenticated.revokeSession(cookie, hostInfo.host);
        response.setHeader('Set-Cookie', sessionCookie('', hostInfo.hostname, 0));
        return sendJson(response, 200, { ok: true });
      }

      const isPublicLoginAsset = PUBLIC_LOGIN_PATHS.has(pathname) && (request.method === 'GET' || request.method === 'HEAD');
      if (isPublicLoginAsset) {
        if (pathname === '/login' && authenticated.enabled && authenticated(request)) {
          return sendEmpty(response, 303, { Location: '/' });
        }
        return await serveStatic(request, response, url, dataDir);
      }

      if (pathname.startsWith('/api/agent/')) {
        const bearerOk = agentService.verifyBearer(request);
        const sessionOk = authenticated.enabled && authenticated(request) && !request.headers.authorization;
        if (!bearerOk && !sessionOk) {
          return sendError(response, new HttpError(401, 'agent token or login required', 'unauthorized'), isHead);
        }
        const actorHeader = typeof request.headers['x-wb-actor'] === 'string' ? request.headers['x-wb-actor'].trim().slice(0, 60) : '';
        const actor = actorHeader || (bearerOk ? 'agent-token' : 'web-session');

        if (pathname === '/api/agent/status' && request.method === 'GET') {
          const state = stateStore.get();
          const sentinel = computeRiskSentinel(state);
          const pendingInbox = state.inbox.filter(i => i && (!i.status || i.status === 'pending')).length;
          return sendJson(response, 200, {
            ok: true,
            version: '2.5.4',
            revision: state.revision,
            directWriteEnabled: agentService.isDirectWriteEnabled(),
            channelOnline: isRelayOnline() === true,
            counts: {
              projects: state.projects.length,
              tasks: state.tasks.length,
              notes: state.notes.length,
              events: state.events.length,
              pendingInbox,
            },
            sentinel: {
              total: sentinel.total,
              counts: sentinel.counts,
              staleDays: sentinel.staleDays,
              nearDueDays: sentinel.nearDueDays,
            },
          });
        }
        if (pathname === '/api/agent/schema' && request.method === 'GET') {
          return sendJson(response, 200, agentService.getSchema());
        }
        if (pathname === '/api/agent/stale' && request.method === 'GET') {
          const state = stateStore.get();
          const staleDays = url.searchParams.has('staleDays') ? Number(url.searchParams.get('staleDays')) : undefined;
          const nearDueDays = url.searchParams.has('nearDueDays') ? Number(url.searchParams.get('nearDueDays')) : undefined;
          return sendJson(response, 200, computeRiskSentinel(state, { staleDays, nearDueDays }));
        }
        if (pathname === '/api/agent/today' && request.method === 'GET') {
          const state = stateStore.get();
          const today = dateKey();
          const sentinel = computeRiskSentinel(state, { today });
          const openTasks = state.tasks.filter(t => t && t.status !== 'done' && t.done !== true);
          const dueTasks = openTasks.filter(t => {
            const due = t.due || t.dueDate || '';
            return Boolean(due && due <= today && !t.waiting);
          });
          const waitingTasks = openTasks.filter(t => {
            const follow = t.followUp || t.followUpDate || '';
            return Boolean(t.waiting) || Boolean(follow && follow <= today);
          });
          const events = state.events.filter(e => e && e.date === today);
          const focusRaw = state.settings?.focus?.[today];
          const focusList = Array.isArray(focusRaw) ? focusRaw : Array.isArray(focusRaw?.items) ? focusRaw.items : [];
          return sendJson(response, 200, {
            today,
            revision: state.revision,
            focus: focusList,
            dueTasks,
            waitingTasks,
            events,
            sentinel,
          });
        }
        if (pathname === '/api/agent/projects' && request.method === 'GET') {
          const state = stateStore.get();
          const statusFilter = (url.searchParams.get('status') || 'active').toLowerCase();
          const q = (url.searchParams.get('q') || '').trim().toLowerCase();
          const projects = state.projects.filter(p => {
            if (!p) return false;
            const archived = p.status === 'archived' || p.archived === true;
            if (statusFilter === 'active' && archived) return false;
            if (q) {
              const hay = [p.name, p.client, p.type, p.stage, p.progress, p.nextStep].join(' ').toLowerCase();
              if (!hay.includes(q)) return false;
            }
            return true;
          });
          return sendJson(response, 200, { revision: state.revision, count: projects.length, projects });
        }
        if (pathname === '/api/agent/tasks' && request.method === 'GET') {
          const state = stateStore.get();
          const statusFilter = (url.searchParams.get('status') || 'open').toLowerCase();
          const pidFilter = (url.searchParams.get('projectId') || '').trim();
          const tasks = state.tasks.filter(t => {
            if (!t) return false;
            const done = t.status === 'done' || t.done === true;
            if (statusFilter === 'open' && done) return false;
            if (statusFilter === 'done' && !done) return false;
            if (statusFilter === 'waiting' && (done || !t.waiting)) return false;
            if (pidFilter && taskProjectId(t) !== pidFilter) return false;
            return true;
          });
          return sendJson(response, 200, { revision: state.revision, count: tasks.length, tasks });
        }
        if (pathname === '/api/agent/inbox' && request.method === 'GET') {
          const state = stateStore.get();
          const items = state.inbox.filter(i => i && (!i.status || i.status === 'pending'));
          return sendJson(response, 200, { revision: state.revision, count: items.length, items });
        }
        if (pathname === '/api/agent/propose' && request.method === 'POST') {
          const body = await readJsonBody(request);
          const { enqueueAgentProposals } = await import('./extra.mjs');
          const res = enqueueAgentProposals(db, {
            projectId: body?.projectId || '',
            suggestions: body?.suggestions,
            actor: body?.actor || actor,
            summary: body?.summary || '',
            dryRun: body?.dryRun === true,
          });
          if (!res.dryRun) {
            agentService.logAudit({
              actor: body?.actor || actor,
              action: 'propose',
              mode: 'propose',
              target: body?.projectId || 'global',
              ok: true,
              detail: `created=${res.items.length},rejected=${res.rejected.length}`,
            });
          }
          return sendJson(response, 200, { ok: true, ...res });
        }
        if (pathname === '/api/agent/apply' && request.method === 'POST') {
          const body = await readJsonBody(request);
          const res = agentService.applyDirectMutation({ ...body, actor: body?.actor || actor });
          return sendJson(response, 200, res);
        }
        if (pathname === '/api/agent/doc') {
          if (request.method === 'GET') {
            const projectId = requireId(url.searchParams.get('projectId'), 'projectId');
            const taskId = requireId(url.searchParams.get('taskId'), 'taskId', { optional: true });
            assertDocumentOwnership(stateStore.get(), projectId, taskId);
            const current = documents.get(projectId, taskId);
            return sendJson(response, 200, {
              projectId,
              taskId,
              version: current.version,
              markdown: current.markdown,
            });
          }
          if (request.method === 'POST') {
            const body = await readJsonBody(request, { maxBytes: MAX_EXTRA_BODY_BYTES });
            if (!isPlainObject(body)) fail(400, 'request body must be an object');
            if (!agentService.isDirectWriteEnabled()) {
              agentService.logAudit({ actor, action: 'doc_put', mode: 'direct', target: String(body.projectId || ''), ok: false, detail: 'direct_write_disabled' });
              fail(403, '受信任 Agent 直写未开启，无法直接覆盖文档，请先在设置页开启直写开关', 'direct_write_disabled');
            }
            const projectId = requireId(body.projectId, 'projectId');
            const taskId = requireId(body.taskId, 'taskId', { optional: true });
            if (typeof body.markdown !== 'string') fail(400, 'markdown must be a string');
            if (!Number.isSafeInteger(body.baseVersion) || body.baseVersion < 0) {
              fail(400, 'baseVersion must be a non-negative integer');
            }
            assertDocumentOwnership(stateStore.get(), projectId, taskId);
            if (body.dryRun === true) {
              const current = documents.get(projectId, taskId);
              if (current.version !== body.baseVersion) {
                fail(409, `Version conflict: expected ${body.baseVersion}, current is ${current.version}`, 'conflict');
              }
              return sendJson(response, 200, { ok: true, dryRun: true, projectId, taskId, nextVersion: current.version + 1, chars: body.markdown.length });
            }
            const saved = documents.save(projectId, taskId, body.markdown, body.baseVersion);
            agentService.logAudit({ actor, action: 'doc_put', mode: 'direct', target: taskId ? `${projectId}/${taskId}` : projectId, ok: true, detail: `v${saved.version}` });
            return sendJson(response, 200, { ok: true, dryRun: false, projectId, taskId, version: saved.version, markdown: saved.markdown });
          }
          return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
        }
        if (pathname === '/api/agent/export' && request.method === 'GET') {
          const format = (url.searchParams.get('format') || 'json').toLowerCase();
          return sendJson(response, 200, buildExportBundle(stateStore, db, format));
        }
        if (pathname === '/api/agent/import' && request.method === 'POST') {
          const body = await readJsonBody(request, { maxBytes: MAX_EXTRA_BODY_BYTES });
          const mode = (body?.mode || 'propose').toLowerCase();
          const dryRun = body?.dryRun === true;
          const preview = previewImport(stateStore, body);
          if (dryRun) {
            const { _parsed, ...publicPreview } = preview;
            return sendJson(response, 200, { ...publicPreview, dryRun: true, mode });
          }
          if (mode === 'propose') {
            const suggestions = [
              ...preview._parsed.projects.filter(x => !x.conflict).map(x => ({ type: 'create_project', ...x.item })),
              ...preview._parsed.tasks.filter(x => !x.conflict).map(x => ({ type: 'create_task', ...x.item })),
              ...preview._parsed.notes.filter(x => !x.conflict).map(x => ({ type: 'create_note', ...x.item })),
              ...preview._parsed.events.filter(x => !x.conflict).map(x => ({ type: 'create_event', ...x.item })),
            ].slice(0, 20);
            if (!suggestions.length) {
              return sendJson(response, 200, { ok: true, mode: 'propose', revision: preview.revision, items: [], rejected: [], note: '无可新增的建议项（全部冲突或为空）' });
            }
            const { enqueueAgentProposals } = await import('./extra.mjs');
            const res = enqueueAgentProposals(db, { projectId: '', suggestions, actor, summary: 'Agent 批量导入建议', dryRun: false });
            agentService.logAudit({ actor, action: 'import', mode: 'propose', target: 'global', ok: true, detail: `items=${res.items.length}` });
            return sendJson(response, 200, { ok: true, mode: 'propose', ...res });
          }
          if (mode === 'direct') {
            if (!agentService.isDirectWriteEnabled()) {
              agentService.logAudit({ actor, action: 'import', mode: 'direct', target: 'global', ok: false, detail: 'direct_write_disabled' });
              fail(403, '受信任 Agent 直写未开启，请使用 --mode propose 或在设置页开启直写开关', 'direct_write_disabled');
            }
            const applied = applyImport(stateStore, documents, body);
            agentService.logAudit({ actor, action: 'import', mode: 'direct', target: 'global', ok: true, detail: JSON.stringify(applied.imported) });
            return sendJson(response, 200, { ...applied, mode: 'direct' });
          }
          fail(400, 'mode must be propose or direct');
        }
        return sendError(response, new HttpError(404, 'agent endpoint not found', 'not_found'), isHead);
      }

      if (pathname === '/api/actions' || pathname.startsWith('/api/actions/')) {
        const hasAuthOrCliHeader = Boolean(request.headers.authorization || request.headers['x-wb-actor']);
        const bearerOk = agentService.verifyBearer(request);
        const sessionOk = !hasAuthOrCliHeader && authenticated(request);
        if (!bearerOk && !sessionOk) {
          return sendError(response, new HttpError(401, 'login or agent token required', 'unauthorized'), isHead);
        }
        if (pathname === '/api/actions' && request.method === 'GET') {
          return sendJson(response, 200, { ok: true, actions: listActions() });
        }
        if (pathname.startsWith('/api/actions/') && request.method === 'POST') {
          const actionName = decodeURIComponent(pathname.slice('/api/actions/'.length)).trim();
          if (!hasAction(actionName)) {
            return sendError(response, new HttpError(404, `未知动作：${actionName}`, 'unknown_action'), isHead);
          }
          if (!sessionOk && bearerOk && !agentService.isDirectWriteEnabled()) {
            agentService.logAudit({
              actor: 'agent-token',
              action: actionName,
              mode: 'action',
              ok: false,
              detail: 'direct_write_disabled',
            });
            return sendError(
              response,
              new HttpError(403, '受信任 Agent 直写未开启，请先改用 wb propose 进入建议收件箱，或在设置页开启直写开关', 'direct_write_disabled'),
              isHead
            );
          }
          const body = await readJsonBody(request);
          if (!isPlainObject(body)) fail(400, 'request body must be an object');
          const input = isPlainObject(body.input) ? body.input : body;
          const baseRevision = Number.isSafeInteger(body.baseRevision) ? body.baseRevision : undefined;
          const actor = sessionOk ? 'web-ui' : (typeof request.headers['x-wb-actor'] === 'string' && request.headers['x-wb-actor'].trim() ? request.headers['x-wb-actor'].trim().slice(0, 60) : 'agent-token');
          const outcome = runPersistedAction(stateStore, actionName, input, {
            baseRevision,
            dryRun: body.dryRun === true,
            actor,
            scopeProjectId: typeof body.scopeProjectId === 'string' ? body.scopeProjectId.trim().slice(0, 120) : '',
          });
          if (!outcome.dryRun) {
            agentService.logAudit({
              actor,
              action: actionName,
              mode: sessionOk ? 'ui-action' : 'agent-action',
              target: outcome.id || '',
              ok: true,
              detail: outcome.message || '',
            });
          }
          return sendJson(response, 200, outcome);
        }
        return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), isHead);
      }

      if (!authenticated(request)) {
        if ((request.method === 'GET' || request.method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
          return sendEmpty(response, 303, { Location: '/login' });
        }
        return sendError(response, new HttpError(401, 'login required', 'unauthorized'), isHead);
      }
      if (pathname === '/api/settings/agent') {
        if (request.method === 'GET') {
          return sendJson(response, 200, agentService.getSettingsView());
        }
        if (request.method === 'POST' || request.method === 'PATCH') {
          const body = await readJsonBody(request, { allowEmpty: true });
          if (!isPlainObject(body) || typeof body.directWriteEnabled !== 'boolean') {
            fail(400, 'directWriteEnabled must be a boolean');
          }
          return sendJson(response, 200, agentService.setDirectWrite(body.directWriteEnabled));
        }
        return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
      }
      if (pathname === '/api/settings/agent/token') {
        if (request.method === 'POST') {
          return sendJson(response, 200, agentService.rotateToken());
        }
        if (request.method === 'DELETE') {
          return sendJson(response, 200, agentService.revokeToken());
        }
        return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
      }
      if (pathname === '/api/export') {
        if (request.method !== 'GET') {
          return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
        }
        const format = (url.searchParams.get('format') || 'json').toLowerCase();
        return sendJson(response, 200, buildExportBundle(stateStore, db, format));
      }
      if (pathname === '/api/import/preview') {
        if (request.method !== 'POST') {
          return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
        }
        const body = await readJsonBody(request, { maxBytes: MAX_EXTRA_BODY_BYTES });
        const { _parsed, ...publicPreview } = previewImport(stateStore, body);
        return sendJson(response, 200, publicPreview);
      }
      if (pathname === '/api/import/apply') {
        if (request.method !== 'POST') {
          return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
        }
        const body = await readJsonBody(request, { maxBytes: MAX_EXTRA_BODY_BYTES });
        return sendJson(response, 200, applyImport(stateStore, documents, body));
      }
      if (pathname === '/api/settings/ai' || pathname === '/api/settings/ai/test') {
        let parsedBody = null;
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          parsedBody = await readJsonBody(request, { allowEmpty: true });
        }
        await aiSettings.handle(request, response, url, parsedBody, isHead);
        if (!response.writableEnded) response.end();
        return;
      }
      if (pathname === '/api/demo-data' && request.method === 'POST') {
        const body = await readJsonBody(request, { allowEmpty: true });
        const action = String((body && body.action) || 'load').toLowerCase();
        const cur = stateStore.get();
        const todayStr = dateKey(new Date());
        const addDays = n => {
          const d = new Date();
          d.setDate(d.getDate() + n);
          return dateKey(d);
        };
        if (!['load','clear'].includes(action)) fail(400,'invalid action');
        if (action === 'load' && STATE_COLLECTIONS.some(k=>cur[k].length)) fail(409,'演示数据只能在空库载入');
        const isDemoId = id => ['demo-proj-presale','demo-proj-general','demo-task-1','demo-task-2','demo-task-3',cur.settings.demoInboxId,cur.settings.demoTaskId].filter(Boolean).includes(id);
        if (action === 'clear' && !cur.settings.demoActive) fail(409,'没有演示数据');
        if (action === 'clear') {
          const next = {
            ...cur,
            projects: cur.projects.filter(p => !isDemoId(p.id)),
            tasks: cur.tasks.filter(t=>!isDemoId(t.id)).map(t=>isDemoId(t.projectId)?{...t,projectId:''}:t),
            settings: {...cur.settings,demoActive:false,demoTaskId:'',demoInboxId:'',focus:Object.fromEntries(Object.entries(cur.settings.focus||{}).map(([k,v])=>[k,v?.items?{...v,items:v.items.filter(x=>!isDemoId(x.taskId))}:v]))},
            notes: cur.notes.filter(n => !isDemoId(n.id)),
            events: cur.events.filter(e => !isDemoId(e.id)),
            inbox: cur.inbox.filter(i => !isDemoId(i.id)),
          };
          const saved = stateStore.save(cur.revision, next);
          return sendJson(response, 200, { ok: true, action: 'clear', revision: saved.revision });
        }
        const nowIso = new Date().toISOString();
        const demoProjects = [
          {
            id: 'demo-proj-presale',
            name: '示例 A：企业园区骨干网升级投标（虚构）',
            type: '技术标书撰写',
            stage: '标书编制',
            status: 'active',
            risk: '中',
            deadline: addDays(5),
            summary: '虚构的 ICT 售前项目示例：展示交付日与跟进日分离、厂商报价催办与截标倒计时。',
            nextAction: '核对核心设备参数与偏离表',
            updatedAt: nowIso,
          },
          {
            id: 'demo-proj-general',
            name: '示例 B：团队知识库与 Agent 协作落地（虚构）',
            type: '通用项目',
            stage: '执行',
            status: 'active',
            risk: '低',
            deadline: addDays(14),
            summary: '虚构的通用项目示例：展示标准四阶段看板、任务拆分与文档版本管理。',
            nextAction: '完成个人 Agent Skill 接入与首次状态核验',
            updatedAt: nowIso,
          },
        ];
        const demoTasks = [
          {
            id: 'demo-task-1',
            title: '完成技术方案第 3 章拓扑图与说明',
            projectId: 'demo-proj-presale',
            dueDate: todayStr,
            priority: 1,
            focus: true,
            status: 'open',
            updatedAt: nowIso,
          },
          {
            id: 'demo-task-2',
            title: '等合作厂商回复核心设备最新报价',
            projectId: 'demo-proj-presale',
            dueDate: addDays(2),
            waiting: true,
            waitingOn: '厂商对接人',
            followUpDate: todayStr,
            priority: 2,
            status: 'open',
            updatedAt: nowIso,
          },
          {
            id: 'demo-task-3',
            title: '等项目方确认测试环境时间窗',
            projectId: 'demo-proj-general',
            dueDate: addDays(3),
            waiting: true,
            waitingOn: '项目技术接口人',
            followUpDate: addDays(1),
            priority: 2,
            status: 'open',
            updatedAt: nowIso,
          },
        ];
        const demoInbox = [
          {
            id: 'demo-inbox-'+cur.revision, kind:'create_task', suggestionType:'create_task', title:'补充安全合规应答', editable:true, targetProjectId:'demo-proj-presale', scopeProjectId:'',
            type: 'create_task', version:1, source:{kind:'agent',label:'演示'},
            status: 'pending',
            summary: '示例 AI 建议：把会后补充的安全合规要求加入待办（确认后才会落库，改完可撤销）',
            projectId: 'demo-proj-presale',
            payload: {
              title: '补充网络隔离与访问控制应答条款',
              projectId: 'demo-proj-presale',
              dueDate: addDays(2),
              priority: 1,
            },
            createdAt: nowIso,
          },
        ];
        const next = {
          ...cur,
          projects: demoProjects, settings: {...cur.settings,demoActive:true,demoInboxId:demoInbox[0].id,demoTaskId:'',focus:{...cur.settings.focus,[todayStr]:{items:[{taskId:'demo-task-1',locked:false}]}}},
          tasks: [...cur.tasks.filter(t => !isDemoId(t.id)), ...demoTasks],
          inbox: [...cur.inbox.filter(i => !isDemoId(i.id)), ...demoInbox],
        };
        const saved = stateStore.save(cur.revision, next);
        return sendJson(response, 200, { ok: true, action: 'load', revision: saved.revision });
      }
      if (pathname.startsWith('/api/learning/')) {
        const action = pathname.slice('/api/learning/'.length);
        const read = ['read', 'records', 'status'].includes(action);
        if (request.method !== (read ? 'GET' : 'POST')) fail(405, 'method not allowed');
        return sendJson(response, 200, await learning.api(action, read ? { day: url.searchParams.get('day'), id: url.searchParams.get('id') || '' } : await readJsonBody(request)));
      }
      if (pathname === '/api/news' || pathname.startsWith('/api/news/')) {
        if (!newsEnabled || !news) {
          return sendError(response, new HttpError(404, 'news plugin is disabled (set WB_ENABLE_NEWS=true to enable)', 'plugin_disabled'), isHead);
        }
        let parsedBody = null;
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          if (pathname === '/api/news/refresh' && !request.headers['content-type']) {
            request.resume();
          } else {
            parsedBody = await readJsonBody(request, { allowEmpty: true });
          }
        }
        await news.handle(request, response, url, parsedBody, isHead);
        if (!response.writableEnded) response.end();
        return;
      }
      if (pathname === '/api/operations' && request.method === 'GET') {
        const status = db.prepare('SELECT report FROM siyuan_heartbeat WHERE id=1').get();
        const base = status ? { ...ops.info, siyuan: JSON.parse(status.report) } : { ...ops.info };
        base.features = { news: newsEnabled, authEnabled: authenticated.enabled };
        return sendJson(response, 200, base);
      }
      if (pathname === '/api/siyuan/status' && request.method === 'POST') {
        const body = await readJsonBody(request);
        if (!isPlainObject(body) || !['running','ok','offline','conflict'].includes(body.phase)
          || !['count','push','pull','revision','issues'].every(k=>Number.isSafeInteger(body[k]) && body[k]>=0)) fail(400,'invalid report');
        const {phase,count,push,pull,revision,issues}=body;
        const details=(Array.isArray(body.details)?body.details:[]).slice(0,30)
          .filter(x=>typeof x==='string').map(x=>x.slice(0,120));
        const report={at:new Date().toISOString(),phase,count,push,pull,revision,issues,details};
        db.prepare('INSERT OR REPLACE INTO siyuan_heartbeat(id,report) VALUES(1,?)').run(JSON.stringify(report));
        return sendJson(response,200,report);
      }
      if (pathname === '/api/siyuan/documents' && request.method === 'GET') {
        const state=stateStore.get();
        const items=db.prepare(`SELECT project_id AS projectId,task_id AS taskId,version,markdown FROM document_versions
          WHERE (project_id,task_id,version) IN (SELECT project_id,task_id,max(version) FROM document_versions GROUP BY project_id,task_id)`).all();
        return sendJson(response,200,{revision:state.revision,items:items.filter(d=>{
          try {assertDocumentOwnership(state,d.projectId,d.taskId);return true;} catch {return false;}
        })});
      }
      if (pathname === '/api/channel' && request.method === 'GET') {
        return sendJson(response,200,{online:isRelayOnline()});
      }
      if (pathname === '/api/state/version' && request.method === 'GET') {
        return sendJson(response, 200, stateStore.getVersion());
      }
      if (pathname === '/api/state') {
        if (request.method === 'GET') {
          return sendJson(response, 200, stateStore.get());
        }
        if (request.method === 'POST') {
          const body = await readJsonBody(request);
          if (!isPlainObject(body)) fail(400, 'request body must be an object');
          const baseRevision = parseBaseRevision(body);
          const stateInput = isPlainObject(body.state) ? body.state : body;
          const saved = stateStore.save(baseRevision, stateInput);
          return sendJson(response, 200, saved);
        }
        return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
      }

      if (pathname === '/api/doc') {
        if (request.method === 'GET') {
          const projectId = requireId(url.searchParams.get('projectId'), 'projectId');
          const taskId = requireId(url.searchParams.get('taskId'), 'taskId', { optional: true });
          assertDocumentOwnership(stateStore.get(), projectId, taskId);
          const current = documents.get(projectId, taskId);
          return sendJson(response, 200, {
            markdown: current.markdown,
            version: current.version,
            history: documents.history(projectId, taskId),
          });
        }
        if (request.method === 'POST') {
          const body = await readJsonBody(request);
          if (!isPlainObject(body)) fail(400, 'request body must be an object');
          const projectId = requireId(body.projectId, 'projectId');
          const taskId = requireId(body.taskId, 'taskId', { optional: true });
          if (typeof body.markdown !== 'string') fail(400, 'markdown must be a string');
          if (!Number.isSafeInteger(body.baseVersion) || body.baseVersion < 0) {
            fail(400, 'baseVersion must be a non-negative integer');
          }
          assertDocumentOwnership(stateStore.get(), projectId, taskId);
          const saved = documents.save(projectId, taskId, body.markdown, body.baseVersion);
          return sendJson(response, 200, {
            markdown: saved.markdown,
            version: saved.version,
            history: documents.history(projectId, taskId),
          });
        }
        return sendError(response, new HttpError(405, 'method not allowed', 'method_not_allowed'), false);
      }

      if (pathname.startsWith('/api/extra/')) {
        let parsedBody = null;
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          const maxBytes = (pathname === '/api/extra/chat' || pathname === '/api/extra/analyze')
            ? MAX_EXTRA_BODY_BYTES
            : MAX_BODY_BYTES;
          parsedBody = await readJsonBody(request, { allowEmpty: true, maxBytes });
        }
        let extra;
        try {
          ({ extra } = await import('./extra.mjs'));
        } catch (error) {
          if (error && error.code === 'ERR_MODULE_NOT_FOUND') {
            return sendError(response, new HttpError(404, 'extra handler is not installed', 'not_found'), isHead);
          }
          throw error;
        }
        if (typeof extra !== 'function') {
          return sendError(response, new HttpError(404, 'extra handler is not available', 'not_found'), isHead);
        }
        await extra(request, response, db, parsedBody, url, { aiSettings });
        if (!response.writableEnded) response.end();
        return;
      }

      if (request.method === 'GET' || request.method === 'HEAD') {
        return await serveStatic(request, response, url, dataDir);
      }

      return sendError(response, new HttpError(404, 'not found', 'not_found'));
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded) response.end();
        return;
      }
      return sendError(response, error, isHead);
    }
  });

  // Windows keeps SQLite files locked until both background services finish.
  let drained = Promise.resolve();
  const closeHttp = server.close.bind(server);
  server.close = function close(callback) {
    return closeHttp(callback ? err => drained.then(() => callback.call(server, err)) : undefined);
  };
  server.on('close', () => {
    let workerStopped;
    try { learning.stopWorker?.(); } catch { /* ignore */ }
    try { workerStopped = news ? news.stopWorker() : Promise.resolve(); } catch { workerStopped = Promise.resolve(); }
    let running;
    try { running = ops.stop(); } catch { running = Promise.resolve(); }
    drained = Promise.allSettled([workerStopped, running]).finally(closeDatabase);
  });
  return server;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const host = process.env.HOST || '127.0.0.1';
  const dataDir = process.env.DATA_DIR || DEFAULT_DATA_DIR;
  const server = createApp(dataDir);
  server.listen(port, host, () => {
    console.log(`presale-AI-workbench listening on http://${host}:${port}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
