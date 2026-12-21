import { createHash } from 'node:crypto';

const DEFAULT_TODOIST_BASE_URL = 'https://api.todoist.com/api/v1';
const DEFAULT_SIYUAN_BASE_URL = 'http://127.0.0.1:6806';
const DEFAULT_TIMEOUT_MS = 15_000;
const TODOIST_PAGE_LIMIT = 200;
const COMPLETED_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const KNOWN_BLOCK_TYPES = new Set(['paragraph', 'heading', 'list', 'code', 'quote', 'table', 'hr']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

function normalizeRootPath(value) {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : '/workdashboard';
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.replace(/\/+$/, '') || '/workdashboard';
}

function normalizePath(value) {
  if (typeof value !== 'string') return '';
  const replaced = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  const withLeading = replaced.startsWith('/') ? replaced : `/${replaced}`;
  return withLeading.replace(/\/+$/, '') || '/';
}

function isPathUnderRoot(docPath, rootPath) {
  if (typeof docPath !== 'string' || !docPath) return false;
  if (docPath.includes('\0') || docPath.includes('\\')) return false;
  const normalized = normalizePath(docPath);
  if (!normalized.startsWith('/')) return false;
  const segments = normalized.split('/');
  if (segments.some(segment => segment === '..' || segment === '.')) return false;
  return normalized.startsWith(`${rootPath}/`);
}

function normalizeMarkdown(markdown) {
  return String(markdown ?? '').replace(/\r\n?/g, '\n').trim();
}

function positiveTimeout(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_TIMEOUT_MS;
}

function pickSecret(raw) {
  for (const key of ['apiToken', 'token', 'apiKey', 'key']) {
    if (typeof raw[key] === 'string' && raw[key]) return raw[key];
  }
  return '';
}

function pickExplicitNowMs(raw) {
  if (raw.now instanceof Date && !Number.isNaN(raw.now.getTime())) return raw.now.getTime();
  if (typeof raw.now === 'number' && Number.isFinite(raw.now)) return raw.now;
  if (typeof raw.now === 'string') {
    const parsed = new Date(raw.now);
    if (!Number.isNaN(parsed.getTime())) return parsed.getTime();
  }
  return Date.now();
}

function safeError(message, props = {}) {
  const error = new Error(message);
  for (const [key, value] of Object.entries(props)) {
    if (value !== undefined) error[key] = value;
  }
  return error;
}

function conflictError(reason) {
  return safeError(`conflict: ${reason}`, {
    name: 'ConflictError',
    status: 409,
    code: 'conflict',
    reason,
  });
}

function httpError(label, status) {
  const props = { status };
  if (status === 409) {
    props.name = 'ConflictError';
    props.code = 'conflict';
  } else if (status === 404) {
    props.code = 'not_found';
  }
  return safeError(`${label} HTTP ${status}`, props);
}

async function requestJson({
  fetchImpl,
  url,
  method = 'GET',
  headers = {},
  body,
  timeoutMs,
  label,
  allowEmpty = false,
}) {
  const controller = new AbortController();
  let timedOut = false;
  let timer;
  let serializedBody;
  if (body !== undefined) {
    try {
      serializedBody = JSON.stringify(body);
    } catch {
      throw safeError(`${label} request encoding failed`);
    }
  }

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(safeError('HTTP request timed out'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  const work = (async () => {
    let response;
    try {
      const fetcher = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
      response = await fetcher(url, {
        method,
        headers,
        body: serializedBody,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch {
      if (timedOut) throw safeError('HTTP request timed out');
      throw safeError(`${label} request failed`);
    }
    if (!response) throw safeError(`${label} request failed`);

    const status = Number(response.status);
    if (
      response.type === 'opaqueredirect'
      || (Number.isFinite(status) && status >= 300 && status < 400)
    ) {
      try { await response.body?.cancel?.(); } catch { /* ignored */ }
      throw safeError('HTTP redirect rejected');
    }

    let text;
    try {
      if (typeof response.text === 'function') {
        text = await response.text();
      } else if (typeof response.json === 'function') {
        text = JSON.stringify(await response.json());
      } else {
        text = '';
      }
    } catch {
      if (timedOut) throw safeError('HTTP request timed out');
      throw safeError(`${label} response read failed`);
    }

    const ok = typeof response.ok === 'boolean'
      ? response.ok
      : Number.isFinite(status) && status >= 200 && status < 300;
    if (!ok) throw httpError(label, Number.isFinite(status) ? status : 0);

    if (!text || !text.trim()) {
      if (allowEmpty) return { status, data: null };
      throw safeError(`${label} empty response`);
    }
    try {
      return { status, data: JSON.parse(text) };
    } catch {
      throw safeError(`${label} invalid JSON`);
    }
  })();

  try {
    return await Promise.race([work, timeoutPromise]);
  } catch (error) {
    if (timedOut) throw safeError('HTTP request timed out');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Todoist API v1 adapter
// ---------------------------------------------------------------------------

function todoistTaskIsDone(raw) {
  return Boolean(
    raw
    && (
      raw.completed === true
      || raw.checked === true
      || raw.status === 'done'
      || raw.completed_at !== undefined && raw.completed_at !== null
      || raw.completedAt !== undefined && raw.completedAt !== null
    )
  );
}

function normalizeTodoistTask(raw, { forceCompleted = false, defaultProjectId = '' } = {}) {
  const source = isPlainObject(raw) ? raw : {};
  const id = source.id !== undefined && source.id !== null ? String(source.id) : '';
  const projectId = source.project_id ?? source.projectId ?? defaultProjectId;
  const done = forceCompleted || todoistTaskIsDone(source);
  const completedAtRaw = source.completed_at ?? source.completedAt ?? null;
  const completedAt = done
    ? (completedAtRaw !== null && completedAtRaw !== undefined
      ? String(completedAtRaw)
      : (source.updated_at ?? source.updatedAt ?? null))
    : null;
  const updatedAtRaw = source.updated_at ?? source.updatedAt ?? null;
  const updatedAt = updatedAtRaw !== null && updatedAtRaw !== undefined ? String(updatedAtRaw) : null;
  const content = source.content ?? source.title ?? '';
  const due = source.due ?? source.due_date ?? null;
  return {
    ...source,
    id,
    project_id: projectId === undefined || projectId === null ? '' : String(projectId),
    projectId: projectId === undefined || projectId === null ? '' : String(projectId),
    content,
    title: source.title ?? content,
    due,
    due_date: source.due_date ?? (typeof due === 'string' ? due : undefined),
    completed: done,
    checked: done,
    status: done ? 'done' : 'todo',
    completed_at: completedAt,
    completedAt,
    updated_at: updatedAt,
    updatedAt,
  };
}

function applyDueToBody(body, due) {
  if (due === undefined || due === null || due === '') {
    body.due_date = null;
    return;
  }
  const text = String(due);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    body.due_date = text;
  } else {
    body.due_datetime = text;
  }
}

function extractTodoistItems(data) {
  if (Array.isArray(data)) return data;
  if (!isPlainObject(data)) return null;
  if (Array.isArray(data.results)) return data.results;
  if (Array.isArray(data.items)) return data.items;
  return null;
}

function createTodoistAdapter({
  token,
  projectId,
  baseUrl,
  timeoutMs,
  completedSince,
  completedUntil,
  nowMs,
  fetchImpl,
  pageLimit,
}) {
  const base = String(baseUrl || DEFAULT_TODOIST_BASE_URL).replace(/\/+$/, '');
  const dedicatedProjectId = typeof projectId === 'string' ? projectId.trim() : '';
  const limit = Number.isInteger(pageLimit) && pageLimit > 0
    ? Math.min(pageLimit, TODOIST_PAGE_LIMIT)
    : TODOIST_PAGE_LIMIT;
  const successCache = new Map();
  const inFlight = new Map();

  function ensureProject(scopeProjectId, { required = false } = {}) {
    if (!dedicatedProjectId) {
      throw safeError('Todoist dedicated projectId is required');
    }
    if (scopeProjectId === undefined || scopeProjectId === null || scopeProjectId === '') {
      if (required) throw conflictError('project_scope');
      return dedicatedProjectId;
    }
    if (String(scopeProjectId) !== dedicatedProjectId) {
      throw conflictError('project_scope');
    }
    return dedicatedProjectId;
  }

  function baseHeaders(contentType = false) {
    const headers = { Accept: 'application/json' };
    if (contentType) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  function writeHeaders(requestId) {
    const headers = baseHeaders(true);
    if (requestId !== undefined && requestId !== null && String(requestId)) {
      headers['X-Request-Id'] = String(requestId);
    }
    return headers;
  }

  function apiUrl(pathname, params = {}) {
    const url = new URL(`${base}${pathname}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  async function apiRequest(pathname, { method = 'GET', params = {}, body, requestId, allowEmpty = false } = {}) {
    return requestJson({
      fetchImpl,
      url: apiUrl(pathname, params),
      method,
      headers: method === 'GET' ? baseHeaders(false) : writeHeaders(requestId),
      body,
      timeoutMs,
      label: 'Todoist API',
      allowEmpty,
    });
  }

  async function listPaginated(pathname, params, { forceCompleted = false } = {}) {
    const collected = [];
    let cursor = null;
    let pageCount = 0;
    let previousCursor = null;
    while (true) {
      const pageParams = { ...params };
      if (cursor) pageParams.cursor = cursor;
      const { data } = await apiRequest(pathname, { params: pageParams });
      const items = extractTodoistItems(data);
      if (!items) throw safeError('Todoist API invalid list response');
      for (const raw of items) {
        if (!isPlainObject(raw) || raw.id === undefined || raw.id === null) continue;
        const taskProject = raw.project_id ?? raw.projectId;
        if (String(taskProject ?? '') !== dedicatedProjectId) continue;
        collected.push(normalizeTodoistTask(raw, {
          forceCompleted,
          defaultProjectId: dedicatedProjectId,
        }));
      }
      const nextCursor = isPlainObject(data) && data.next_cursor !== undefined && data.next_cursor !== null
        ? data.next_cursor
        : null;
      if (!nextCursor) break;
      if (typeof nextCursor !== 'string' || !nextCursor || nextCursor === previousCursor || nextCursor === cursor) {
        throw safeError('Todoist API invalid pagination cursor');
      }
      previousCursor = cursor;
      cursor = nextCursor;
      pageCount += 1;
      if (pageCount > 10_000) throw safeError('Todoist API pagination limit exceeded');
    }
    return collected;
  }

  function completedRange() {
    const until = typeof completedUntil === 'string' && completedUntil
      ? completedUntil
      : new Date(nowMs).toISOString();
    let since = typeof completedSince === 'string' && completedSince ? completedSince : '';
    if (!since) {
      const untilMs = new Date(until).getTime();
      const baseMs = Number.isFinite(untilMs) ? untilMs : nowMs;
      since = new Date(baseMs - COMPLETED_WINDOW_MS).toISOString();
    }
    return { since, until };
  }

  async function listActiveTasks() {
    return listPaginated('/tasks', {
      project_id: dedicatedProjectId,
      limit,
    });
  }

  async function listCompletedTasks() {
    const { since, until } = completedRange();
    return listPaginated('/tasks/completed/by_completion_date', {
      since,
      until,
      project_id: dedicatedProjectId,
      limit,
    }, { forceCompleted: true });
  }

  async function listTasks(options = {}) {
    ensureProject(options && options.projectId, { required: true });
    const active = await listActiveTasks();
    const completed = await listCompletedTasks();
    const byId = new Map();
    for (const task of active) {
      if (task.id) byId.set(task.id, task);
    }
    for (const task of completed) {
      if (task.id) byId.set(task.id, task);
    }
    return [...byId.values()];
  }

  function requireTaskId(taskId) {
    if (taskId === undefined || taskId === null || !String(taskId).trim()) {
      throw safeError('Todoist task id is required');
    }
    return String(taskId);
  }

  async function getOwnedTask(taskId) {
    const id = requireTaskId(taskId);
    const { data } = await apiRequest(`/tasks/${encodeURIComponent(id)}`);
    if (!isPlainObject(data)) throw safeError('Todoist API invalid task response');
    const returnedId = data.id !== undefined && data.id !== null ? String(data.id) : '';
    if (returnedId && returnedId !== id) throw conflictError('task_ownership');
    const project = data.project_id ?? data.projectId;
    if (String(project ?? '') !== dedicatedProjectId) {
      throw conflictError('task_ownership');
    }
    return normalizeTodoistTask(data, { defaultProjectId: dedicatedProjectId });
  }

  async function findCompletedOwnedTask(taskId) {
    const id = requireTaskId(taskId);
    const completed = await listCompletedTasks();
    const found = completed.find(task => task.id === id);
    if (!found || found.project_id !== dedicatedProjectId) {
      throw conflictError('task_ownership');
    }
    return found;
  }

  async function getOwnedTaskForMutation(taskId, { allowCompletedFallback = false } = {}) {
    try {
      return await getOwnedTask(taskId);
    } catch (error) {
      if (allowCompletedFallback && error && error.status === 404) {
        return findCompletedOwnedTask(taskId);
      }
      throw error;
    }
  }

  async function dedupeMutation(operation, requestId, fn) {
    if (requestId === undefined || requestId === null || !String(requestId)) return fn();
    const key = `${operation}:${String(requestId)}`;
    if (successCache.has(key)) return successCache.get(key);
    if (inFlight.has(key)) return inFlight.get(key);
    const pending = (async () => {
      try {
        const result = await fn();
        successCache.set(key, result);
        return result;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, pending);
    return pending;
  }

  async function createTask(task, options = {}) {
    const safeTask = isPlainObject(task) ? task : {};
    if (safeTask.projectId !== undefined && safeTask.projectId !== null && safeTask.projectId !== '') {
      ensureProject(safeTask.projectId);
    }
    if (options.projectId !== undefined && options.projectId !== null && options.projectId !== '') {
      ensureProject(options.projectId);
    }
    ensureProject(undefined);
    const title = safeTask.title ?? safeTask.content;
    if (typeof title !== 'string' || !title.trim()) {
      throw safeError('Todoist task title is required');
    }
    const requestId = options.requestId;
    return dedupeMutation('createTask', requestId, async () => {
      const body = {
        content: title,
        project_id: dedicatedProjectId,
      };
      if (safeTask.due !== undefined && safeTask.due !== null && safeTask.due !== '') {
        applyDueToBody(body, safeTask.due);
      }
      const { data } = await apiRequest('/tasks', {
        method: 'POST',
        body,
        requestId,
      });
      if (!isPlainObject(data)) throw safeError('Todoist API invalid task response');
      const returnedProject = data.project_id ?? data.projectId;
      if (returnedProject !== undefined && returnedProject !== null && String(returnedProject) !== dedicatedProjectId) {
        throw conflictError('task_ownership');
      }
      const normalized = normalizeTodoistTask(data, { defaultProjectId: dedicatedProjectId });
      if (!normalized.id) throw safeError('Todoist createTask did not return an id');
      return normalized;
    });
  }

  async function closeTask(taskId, requestId) {
    return apiRequest(`/tasks/${encodeURIComponent(taskId)}/close`, {
      method: 'POST',
      requestId,
      allowEmpty: true,
    });
  }

  async function reopenTaskInternal(taskId, requestId) {
    return apiRequest(`/tasks/${encodeURIComponent(taskId)}/reopen`, {
      method: 'POST',
      requestId,
      allowEmpty: true,
    });
  }

  async function completeTask(taskId, options = {}) {
    const id = requireTaskId(taskId);
    if (options.projectId !== undefined && options.projectId !== null && options.projectId !== '') {
      ensureProject(options.projectId);
    }
    ensureProject(undefined);
    const requestId = options.requestId;
    return dedupeMutation('completeTask', requestId, async () => {
      const current = await getOwnedTaskForMutation(id, { allowCompletedFallback: true });
      if (current.status === 'done') return current;
      await closeTask(id, requestId);
      const completedAt = options.completedAt !== undefined && options.completedAt !== null
        ? String(options.completedAt)
        : new Date().toISOString();
      return {
        ...current,
        status: 'done',
        completed: true,
        checked: true,
        completed_at: completedAt,
        completedAt,
      };
    });
  }

  async function reopenTask(taskId, options = {}) {
    const id = requireTaskId(taskId);
    if (options.projectId !== undefined && options.projectId !== null && options.projectId !== '') {
      ensureProject(options.projectId);
    }
    ensureProject(undefined);
    const requestId = options.requestId;
    return dedupeMutation('reopenTask', requestId, async () => {
      const current = await getOwnedTaskForMutation(id, { allowCompletedFallback: true });
      await reopenTaskInternal(id, requestId);
      return {
        ...current,
        status: 'todo',
        completed: false,
        checked: false,
        completed_at: null,
        completedAt: null,
      };
    });
  }

  async function updateTask(taskId, patch, options = {}) {
    const id = requireTaskId(taskId);
    if (options.projectId !== undefined && options.projectId !== null && options.projectId !== '') {
      ensureProject(options.projectId);
    }
    ensureProject(undefined);
    const safePatch = isPlainObject(patch) ? patch : {};
    const requestId = options.requestId;
    return dedupeMutation('updateTask', requestId, async () => {
      const wantsTodo = safePatch.status === 'todo';
      const wantsDone = safePatch.status === 'done';
      let current = await getOwnedTaskForMutation(id, { allowCompletedFallback: wantsTodo });
      const body = {};
      if (Object.prototype.hasOwnProperty.call(safePatch, 'title')) {
        const title = String(safePatch.title ?? '');
        if (!title.trim()) throw safeError('Todoist task title is required');
        body.content = title;
      }
      if (Object.prototype.hasOwnProperty.call(safePatch, 'due')) {
        applyDueToBody(body, safePatch.due);
      }

      if (wantsTodo) {
        await reopenTaskInternal(id, requestId);
        current = {
          ...current,
          status: 'todo',
          completed: false,
          checked: false,
          completed_at: null,
          completedAt: null,
        };
      }

      if (Object.keys(body).length > 0) {
        const { data } = await apiRequest(`/tasks/${encodeURIComponent(id)}`, {
          method: 'POST',
          body,
          requestId,
        });
        if (!isPlainObject(data)) throw safeError('Todoist API invalid task response');
        const returnedProject = data.project_id ?? data.projectId;
        if (returnedProject !== undefined && returnedProject !== null && String(returnedProject) !== dedicatedProjectId) {
          throw conflictError('task_ownership');
        }
        current = normalizeTodoistTask(data, {
          forceCompleted: wantsDone,
          defaultProjectId: dedicatedProjectId,
        });
        if (wantsTodo) {
          current = {
            ...current,
            status: 'todo',
            completed: false,
            checked: false,
            completed_at: null,
            completedAt: null,
          };
        }
      }

      if (wantsDone && current.status !== 'done') {
        await closeTask(id, requestId);
        current = {
          ...current,
          status: 'done',
          completed: true,
          checked: true,
          completed_at: current.completed_at ?? new Date().toISOString(),
          completedAt: current.completedAt ?? current.completed_at ?? new Date().toISOString(),
        };
      }
      return current;
    });
  }

  return {
    holdAmbiguousCreates: true,
    listTasks,
    createTask,
    updateTask,
    completeTask,
    reopenTask,
  };
}

// ---------------------------------------------------------------------------
// SiYuan kernel API adapter (dedicated notebook + root tree only)
// ---------------------------------------------------------------------------

function extractSiYuanDocId(data) {
  if (typeof data === 'string' && data.trim()) return data.trim();
  if (isPlainObject(data)) {
    for (const key of ['id', 'docId', 'documentId']) {
      if (typeof data[key] === 'string' && data[key].trim()) return data[key].trim();
    }
  }
  return '';
}

function extractExportMarkdown(data) {
  if (typeof data === 'string') return data;
  if (isPlainObject(data)) {
    if (typeof data.content === 'string') return data.content;
    if (typeof data.markdown === 'string') return data.markdown;
    if (typeof data.md === 'string') return data.md;
  }
  return null;
}

function siYuanEnvelopeIsNotFound(envelope) {
  if (!isPlainObject(envelope)) return false;
  if (envelope.code === 3) return true;
  const message = String(envelope.msg ?? envelope.message ?? '');
  return /not\s*found|not\s*exist|不存在|未找到/i.test(message);
}

function extractProtectedFragments(markdown, rawMeta) {
  const fragments = new Set();
  const add = value => {
    const text = String(value ?? '').trim();
    if (text) fragments.add(text);
  };
  const text = String(markdown ?? '');
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\{:[^\n]*\}\s*$/.test(line)) add(line);
  }
  for (const match of text.matchAll(/\{:[^{}\r\n]*\}/g)) add(match[0]);
  for (const match of text.matchAll(/\{\{[\s\S]*?\}\}/g)) add(match[0]);
  for (const match of text.matchAll(/\(\([^()\r\n]+\)\)/g)) add(match[0]);

  if (isPlainObject(rawMeta) && Array.isArray(rawMeta.blocks)) {
    for (const block of rawMeta.blocks) {
      if (!isPlainObject(block)) continue;
      const type = typeof block.type === 'string' ? block.type : 'unknown';
      if (block.protected || block.unknown || !KNOWN_BLOCK_TYPES.has(type)) {
        add(block.markdown ?? block.content ?? block.text);
      }
    }
  }
  return [...fragments];
}

function createSiYuanAdapter({
  token,
  notebookId,
  rootPath,
  baseUrl,
  timeoutMs,
  fetchImpl,
}) {
  const base = String(baseUrl || DEFAULT_SIYUAN_BASE_URL).replace(/\/+$/, '');
  const dedicatedNotebookId = typeof notebookId === 'string' ? notebookId.trim() : '';
  const managedRoot = normalizeRootPath(rootPath);

  function kernelHeaders() {
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (token) headers.Authorization = `Token ${token}`;
    return headers;
  }

  async function callKernel(pathname, body) {
    const { data } = await requestJson({
      fetchImpl,
      url: `${base}${pathname}`,
      method: 'POST',
      headers: kernelHeaders(),
      body,
      timeoutMs,
      label: 'SiYuan API',
    });
    if (!isPlainObject(data)) throw safeError('SiYuan API invalid response');
    return data;
  }

  function assertEnvelopeOk(envelope) {
    if (!isPlainObject(envelope)) throw safeError('SiYuan API invalid response');
    if (envelope.code !== 0) {
      const code = Number.isFinite(envelope.code) ? envelope.code : -1;
      const error = safeError(`SiYuan API failed (code ${code})`);
      error.code = code;
      throw error;
    }
    return envelope.data;
  }

  function ensureNotebook(scopeNotebookId) {
    if (!dedicatedNotebookId) throw safeError('SiYuan notebookId is required');
    if (scopeNotebookId !== undefined && scopeNotebookId !== null && scopeNotebookId !== '') {
      if (String(scopeNotebookId) !== dedicatedNotebookId) {
        throw conflictError('notebook_scope');
      }
    }
    return dedicatedNotebookId;
  }

  function ensureManagedPath(docPath) {
    if (!isPathUnderRoot(docPath, managedRoot)) {
      throw conflictError('path_scope');
    }
    return normalizePath(docPath);
  }

  function metadataNotebook(meta) {
    return typeof meta.notebookId === 'string' ? meta.notebookId : '';
  }

  async function readDocMeta(docId) {
    if (typeof docId !== 'string' || !docId.trim()) {
      throw safeError('SiYuan document id is required');
    }
    let envelope;
    try {
      envelope = await callKernel('/api/filetree/getDoc', { id: docId });
    } catch (error) {
      if (error && error.status === 404) return null;
      throw error;
    }
    if (!isPlainObject(envelope)) throw safeError('SiYuan API invalid response');
    if (envelope.code !== 0) {
      if (siYuanEnvelopeIsNotFound(envelope)) return null;
      assertEnvelopeOk(envelope);
    }
    const data = envelope.data;
    if (!isPlainObject(data)) return null;
    let rawId = data.id;
    if (typeof rawId !== 'string' || !rawId) rawId = docId;
    const notebook = data.box ?? data.notebook ?? data.notebookId ?? '';
    if (rawId !== docId) throw conflictError('document_identity');
    let docPath = data.hPath || data.path || '';
    if (!data.hPath && docPath.endsWith('.sy')) {
      const humanPath = assertEnvelopeOk(await callKernel('/api/filetree/getHPathByID', { id: docId }));
      if (typeof humanPath !== 'string' || !humanPath.startsWith('/')) throw conflictError('path_scope');
      docPath = humanPath;
    }
    return {
      id: rawId,
      notebookId: notebook === undefined || notebook === null ? '' : String(notebook),
      path: docPath,
      raw: data,
    };
  }

  async function exportMarkdown(docId) {
    const envelope = await callKernel('/api/export/exportMdContent', {
      id: docId,
      yfm: false,
      addTitle: false,
    });
    const data = assertEnvelopeOk(envelope);
    const markdown = extractExportMarkdown(data);
    if (markdown === null) throw safeError('SiYuan export response missing markdown');
    return markdown;
  }

  function computeRevision(meta, markdown) {
    const raw = isPlainObject(meta.raw) ? meta.raw : {};
    const info = isPlainObject(raw.docInfo) ? raw.docInfo : {};
    const explicit = raw.revision ?? raw.version ?? raw.updated ?? raw.updatedAt
      ?? info.revision ?? info.version ?? info.updated ?? info.updatedAt;
    const digest = sha256Hex(`${meta.id}\n${meta.path}\n${markdown}`);
    return explicit !== undefined && explicit !== null && String(explicit) !== ''
      ? `${String(explicit)}:${digest}`
      : digest;
  }

  async function readDocBody(docId) {
    const meta = await readDocMeta(docId);
    if (!meta) return null;
    const markdown = await exportMarkdown(meta.id);
    return {
      meta,
      markdown,
      revision: computeRevision(meta, markdown),
    };
  }

  async function getDoc(docId) {
    if (/^[a-f0-9]{22}$/.test(docId)) return null;
    const meta = await readDocMeta(docId);
    if (!meta) return null;
    if (metadataNotebook(meta) !== dedicatedNotebookId || !isPathUnderRoot(meta.path, managedRoot)) {
      return null;
    }
    const markdown = await exportMarkdown(meta.id);
    return {
      id: meta.id,
      path: meta.path,
      notebookId: metadataNotebook(meta),
      markdown,
      revision: computeRevision(meta, markdown),
    };
  }

  function assertManagedMeta(meta, { requireNotebook = true } = {}) {
    if (!meta) throw conflictError('remote_missing');
    const notebook = metadataNotebook(meta);
    if (requireNotebook && notebook !== dedicatedNotebookId) {
      throw conflictError('notebook_scope');
    }
    if (notebook && notebook !== dedicatedNotebookId) {
      throw conflictError('notebook_scope');
    }
    if (!isPathUnderRoot(meta.path, managedRoot)) {
      throw conflictError('path_scope');
    }
  }

  async function createDoc(input = {}) {
    const safeInput = isPlainObject(input) ? input : {};
    ensureNotebook(safeInput.notebookId);
    const path = ensureManagedPath(safeInput.path);
    if (typeof safeInput.markdown !== 'string') {
      throw conflictError('invalid_markdown');
    }
    const markdown = safeInput.markdown;
    const envelope = await callKernel('/api/filetree/createDocWithMd', {
      notebook: dedicatedNotebookId,
      path,
      markdown,
    });
    const data = assertEnvelopeOk(envelope);
    const docId = extractSiYuanDocId(data);
    if (!docId) throw safeError('SiYuan createDocWithMd did not return a document id');

    const readBackMeta = await readDocMeta(docId);
    if (!readBackMeta) throw conflictError('readback_missing');
    assertManagedMeta(readBackMeta, { requireNotebook: false });
    if (!readBackMeta.notebookId) readBackMeta.notebookId = dedicatedNotebookId;
    if (metadataNotebook(readBackMeta) !== dedicatedNotebookId) {
      throw conflictError('notebook_scope');
    }
    if (normalizePath(readBackMeta.path) !== path) {
      throw conflictError('path_mismatch');
    }
    const readBackMarkdown = await exportMarkdown(docId);
    if (normalizeMarkdown(readBackMarkdown) !== normalizeMarkdown(markdown)) {
      throw conflictError('readback_mismatch');
    }
    return {
      id: docId,
      notebookId: metadataNotebook(readBackMeta),
      path: readBackMeta.path,
      markdown: readBackMarkdown,
      blocks: Array.isArray(safeInput.blocks) ? safeInput.blocks : undefined,
      revision: computeRevision(readBackMeta, readBackMarkdown),
    };
  }

  async function updateDoc(docId, patch = {}) {
    if (typeof docId !== 'string' || !docId.trim()) {
      throw conflictError('invalid_doc_id');
    }
    const safePatch = isPlainObject(patch) ? patch : {};
    if (typeof safePatch.markdown !== 'string') {
      throw conflictError('invalid_markdown');
    }
    const outgoingMarkdown = safePatch.markdown;
    const meta = await readDocMeta(docId);
    assertManagedMeta(meta, { requireNotebook: true });

    const beforeMarkdown = await exportMarkdown(meta.id);
    const beforeRevision = computeRevision(meta, beforeMarkdown);
    const baseRevision = safePatch.baseRevision;
    if (baseRevision === undefined || baseRevision === null || String(baseRevision) === '') {
      throw conflictError('base_revision_missing');
    }
    if (String(baseRevision) !== String(beforeRevision)) {
      throw conflictError('remote_changed');
    }
    if (beforeMarkdown.trim() !== '' && outgoingMarkdown.trim() === '') {
      throw conflictError('deletion_blocked');
    }

    const protectedFragments = extractProtectedFragments(beforeMarkdown, meta.raw);
    const normalizedOutgoing = normalizeMarkdown(outgoingMarkdown);
    for (const fragment of protectedFragments) {
      if (!normalizedOutgoing.includes(fragment)) {
        throw conflictError('unknown_block');
      }
    }

    const envelope = await callKernel('/api/block/updateBlock', {
      id: docId,
      dataType: 'markdown',
      data: outgoingMarkdown,
    });
    assertEnvelopeOk(envelope);

    const afterMeta = await readDocMeta(docId);
    assertManagedMeta(afterMeta, { requireNotebook: true });
    if (normalizePath(afterMeta.path) !== normalizePath(meta.path)) {
      throw conflictError('path_changed');
    }
    const afterMarkdown = await exportMarkdown(docId);
    if (normalizeMarkdown(afterMarkdown) !== normalizeMarkdown(outgoingMarkdown)) {
      throw conflictError('readback_mismatch');
    }
    return {
      id: docId,
      notebookId: metadataNotebook(afterMeta),
      path: afterMeta.path,
      markdown: afterMarkdown,
      blocks: Array.isArray(safePatch.blocks) ? safePatch.blocks : undefined,
      revision: computeRevision(afterMeta, afterMarkdown),
    };
  }

  return {
    holdAmbiguousCreates: true,
    getDoc,
    createDoc,
    updateDoc,
  };
}

// ---------------------------------------------------------------------------
// Public configuration builder
// ---------------------------------------------------------------------------

export function buildConfig(raw) {
  const input = isPlainObject(raw) ? raw : {};

  const rawSiYuan = isPlainObject(input.siyuan) ? input.siyuan : {};
  const siyuanNotebookId = typeof rawSiYuan.notebookId === 'string' ? rawSiYuan.notebookId : '';
  const siyuanRootPath = normalizeRootPath(rawSiYuan.rootPath);
  const siyuanAdapter = createSiYuanAdapter({
    token: pickSecret(rawSiYuan),
    notebookId: siyuanNotebookId,
    rootPath: siyuanRootPath,
    baseUrl: typeof rawSiYuan.baseUrl === 'string' && rawSiYuan.baseUrl
      ? rawSiYuan.baseUrl
      : DEFAULT_SIYUAN_BASE_URL,
    timeoutMs: positiveTimeout(rawSiYuan.timeoutMs),
    fetchImpl: typeof rawSiYuan.fetch === 'function'
      ? rawSiYuan.fetch
      : typeof input.fetch === 'function' ? input.fetch : undefined,
  });

  const rawTodoist = isPlainObject(input.todoist) ? input.todoist : {};
  const todoistProjectId = typeof rawTodoist.projectId === 'string' ? rawTodoist.projectId : '';
  const todoistLocalProjectId = typeof rawTodoist.localProjectId === 'string'
    ? rawTodoist.localProjectId
    : typeof rawTodoist.defaultProjectId === 'string'
      ? rawTodoist.defaultProjectId
      : '';
  const todoistAdapter = createTodoistAdapter({
    token: pickSecret(rawTodoist),
    projectId: todoistProjectId,
    baseUrl: typeof rawTodoist.baseUrl === 'string' && rawTodoist.baseUrl
      ? rawTodoist.baseUrl
      : DEFAULT_TODOIST_BASE_URL,
    timeoutMs: positiveTimeout(rawTodoist.timeoutMs),
    completedSince: typeof rawTodoist.completedSince === 'string' ? rawTodoist.completedSince : undefined,
    completedUntil: typeof rawTodoist.completedUntil === 'string' ? rawTodoist.completedUntil : undefined,
    nowMs: pickExplicitNowMs(rawTodoist.now !== undefined ? rawTodoist : input),
    fetchImpl: typeof rawTodoist.fetch === 'function'
      ? rawTodoist.fetch
      : typeof input.fetch === 'function' ? input.fetch : undefined,
    pageLimit: rawTodoist.pageLimit,
  });

  const rawCalendar = isPlainObject(input.calendar) ? input.calendar : {};
  const calendarConfig = {
    enabled: rawCalendar.enabled === true,
    source: 'ical',
  };
  if (typeof rawCalendar.icalText === 'string') {
    calendarConfig.icalText = rawCalendar.icalText;
  }

  const config = {
    siyuan: {
      enabled: rawSiYuan.enabled === true,
      notebookId: siyuanNotebookId,
      rootPath: siyuanRootPath,
      adapter: siyuanAdapter,
    },
    todoist: {
      enabled: rawTodoist.enabled === true,
      projectId: todoistProjectId,
      localProjectId: todoistLocalProjectId,
      adapter: todoistAdapter,
    },
    calendar: calendarConfig,
  };
  if (input.now !== undefined) config.now = input.now;
  return config;
}
