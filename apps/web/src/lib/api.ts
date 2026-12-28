export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class DocumentConflictError extends ApiError {
  constructor(
    message: string,
    public readonly serverDocument: { version: number; markdown: string }
  ) {
    super(409, 'version_conflict', message);
    this.name = 'DocumentConflictError';
  }
}

let currentCsrfToken = '';

export function setCsrfToken(token: string | undefined): void {
  currentCsrfToken = token ?? '';
}

export function getCsrfToken(): string {
  return currentCsrfToken;
}

/**
 * Standalone desktop sidecar handshake secret, supplied by Tauri `get_desktop_mode`.
 * Sent on every API request so the embedded loopback backend can auto-authenticate
 * the local WebView without a manual password (unless the local passcode lock is on).
 */
let standaloneHandshakeSecret: string | null = null;
let standaloneHandshakeOrigin: string | null = null;
let standaloneModeEnabled = false;

export function setStandaloneMode(active: boolean): void {
  standaloneModeEnabled = active;
}

export function isStandaloneMode(): boolean {
  return standaloneModeEnabled;
}

export function normalizeHttpOrigin(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.origin || parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function setStandaloneHandshake(secret: string | null, origin?: string | null): void {
  standaloneHandshakeSecret = secret && secret.trim() ? secret.trim() : null;
  if (!standaloneHandshakeSecret) {
    standaloneHandshakeOrigin = null;
    return;
  }
  standaloneModeEnabled = true;
  standaloneHandshakeOrigin = normalizeHttpOrigin(origin);
}

export function getStandaloneHandshakeOrigin(): string | null {
  return standaloneHandshakeOrigin;
}

export function buildStandaloneTargetUrl(path: string, explicitBase?: string | null): string | null {
  const origin = normalizeHttpOrigin(explicitBase ?? standaloneHandshakeOrigin);
  if (!origin) return null;
  try {
    return new URL(path, origin).toString();
  } catch {
    return null;
  }
}

/**
 * Resolves a request target according to the active runtime mode.
 * Only allows http(s) URLs with a valid non-opaque origin (rejects ftp:, file:, null, etc.).
 * In standalone sidecar mode, relative API paths are routed to the trusted sidecar origin;
 * if the sidecar origin is missing or invalid, returns null so callers fail closed.
 */
export function resolveApiTargetUrl(path: string, explicitBase?: string | null): string | null {
  if (explicitBase !== undefined && explicitBase !== null && explicitBase !== '') {
    const baseOrigin = normalizeHttpOrigin(explicitBase);
    if (!baseOrigin) return null;
    try {
      const target = new URL(path, baseOrigin);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
      if (!target.origin || target.origin === 'null') return null;
      return target.toString();
    } catch {
      return null;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)) {
    try {
      const parsed = new URL(path);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (!parsed.origin || parsed.origin === 'null') return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }
  if (standaloneModeEnabled || standaloneHandshakeOrigin) {
    return buildStandaloneTargetUrl(path);
  }
  return path;
}

function shouldAttachStandaloneHandshake(path: string): boolean {
  if (!standaloneHandshakeSecret || !standaloneHandshakeOrigin) return false;
  try {
    const base =
      typeof window !== 'undefined' && window.location
        ? window.location.origin
        : standaloneHandshakeOrigin;
    const targetOrigin = new URL(path, base).origin;
    return targetOrigin === standaloneHandshakeOrigin;
  } catch {
    return false;
  }
}

export function getStandaloneHandshakeHeaders(targetUrl: string): Record<string, string> {
  if (!standaloneHandshakeSecret || !shouldAttachStandaloneHandshake(targetUrl)) {
    return {};
  }
  return { 'X-Workbench-Standalone': standaloneHandshakeSecret };
}

export async function apiFetch<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers ?? {}),
  };

  const resolvedTarget = resolveApiTargetUrl(path);
  if (!resolvedTarget) {
    throw new ApiError(503, 'standalone_origin_missing', '侧车地址缺失，已停止请求');
  }

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (method !== 'GET' && method !== 'HEAD' && currentCsrfToken) {
    headers['X-CSRF-Token'] = currentCsrfToken;
  }
  if (shouldAttachStandaloneHandshake(resolvedTarget)) {
    headers['X-Workbench-Standalone'] = standaloneHandshakeSecret!;
  }

  const res = await fetch(resolvedTarget, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const code = String(data?.code ?? `http_${res.status}`);
    const msg =
      typeof data?.error === 'string'
        ? data.error
        : `请求失败 (${res.status})`;
    const details =
      data?.details && typeof data.details === 'object' && !Array.isArray(data.details)
        ? (data.details as Record<string, unknown>)
        : undefined;
    throw new ApiError(res.status, code, msg, details);
  }
  return data as T;
}

export async function fetchProjectDocument(
  projectId: string,
  taskId?: string
): Promise<import('./document-versions').ProjectDocumentSnapshot> {
  const qs = new URLSearchParams({ projectId });
  if (taskId) qs.set('taskId', taskId);
  return apiFetch<import('./document-versions').ProjectDocumentSnapshot>(
    `/api/documents?${qs.toString()}`
  );
}

export async function fetchProjectDocumentHistory(
  projectId: string,
  taskId?: string
): Promise<import('./document-versions').DocumentVersionHistoryItem[]> {
  const doc = await fetchProjectDocument(projectId, taskId);
  return doc.history ?? [];
}

export async function saveProjectDocument(
  payload: import('./document-versions').DocumentSavePayload
): Promise<{
  document: import('./document-versions').SavedDocumentPayload;
  history: import('./document-versions').DocumentVersionHistoryItem[];
}> {
  try {
    const res = await executeAction<{
      document: import('./document-versions').SavedDocumentPayload;
      history?: import('./document-versions').DocumentVersionHistoryItem[];
    }>('doc.save', {
      projectId: payload.projectId,
      ...(payload.taskId ? { taskId: payload.taskId } : {}),
      markdown: payload.markdown,
      baseVersion: payload.baseVersion,
    }, { baseVersion: payload.baseVersion });
    return { document: res.data.document, history: res.data.history ?? [] };
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      const raw = err.details?.serverDocument;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const server = raw as { version?: unknown; markdown?: unknown };
        if (typeof server.version === 'number' && typeof server.markdown === 'string') {
          throw new DocumentConflictError(err.message, {
            version: server.version,
            markdown: server.markdown,
          });
        }
      }
    }
    throw err;
  }
}

export function generateClientMutationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export async function executeAction<T = Record<string, unknown>>(
  actionName: string,
  payload: Record<string, unknown>,
  options: {
    baseVersion?: number;
    idempotencyKey?: string;
    clientMutationId?: string;
    expectedActorUserId?: string;
    dryRun?: boolean;
  } = {}
): Promise<{ ok: true; actionName: string; batchId?: string; data: T }> {
  return apiFetch(`/api/actions/${encodeURIComponent(actionName)}`, {
    method: 'POST',
    body: {
      via: 'web',
      payload,
      ...(options.baseVersion !== undefined ? { baseVersion: options.baseVersion } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.clientMutationId ? { clientMutationId: options.clientMutationId } : {}),
      ...(options.expectedActorUserId ? { expectedActorUserId: options.expectedActorUserId } : {}),
      ...(options.dryRun ? { dryRun: true } : {}),
    },
  });
}

export function todayYmdLocal(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function addDaysYmdLocal(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

export interface TranscribeAudioResult {
  ok: true;
  text: string;
  rawText: string;
  corrected: boolean;
  sttLatencyMs: number;
  totalLatencyMs: number;
}

export async function transcribeAudio(
  audioBlob: Blob,
  options: {
    mode?: 'dictation' | 'capture' | 'agent_chat';
    projectId?: string | null;
    baseUrl?: string;
    bearerToken?: string;
  } = {}
): Promise<TranscribeAudioResult> {
  const fd = new FormData();
  const mime = (audioBlob.type || 'audio/webm').split(';')[0] || 'audio/webm';
  const ext = mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('wav') ? 'wav' : mime.includes('ogg') ? 'ogg' : 'webm';
  fd.append('file', audioBlob, `recording.${ext}`);
  if (options.mode) fd.append('mode', options.mode);
  if (options.projectId) fd.append('projectId', options.projectId);

  const targetUrl =
    options.baseUrl !== undefined && options.baseUrl !== ''
      ? resolveApiTargetUrl('/api/ai/transcribe', options.baseUrl)
      : resolveApiTargetUrl('/api/ai/transcribe');
  if (!targetUrl) {
    throw new ApiError(503, 'standalone_origin_missing', '侧车地址缺失或无效，已停止语音转写请求');
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.bearerToken) {
    headers.Authorization = `Bearer ${options.bearerToken}`;
  } else {
    if (currentCsrfToken) headers['X-CSRF-Token'] = currentCsrfToken;
    if (shouldAttachStandaloneHandshake(targetUrl)) headers['X-Workbench-Standalone'] = standaloneHandshakeSecret!;
  }

  const res = await fetch(targetUrl, {
    method: 'POST',
    headers,
    credentials: options.bearerToken ? 'omit' : 'same-origin',
    body: fd,
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const code = String(data?.code ?? `http_${res.status}`);
    const msg = typeof data?.error === 'string' ? data.error : `转写失败 (${res.status})`;
    throw new ApiError(res.status, code, msg);
  }
  return data as unknown as TranscribeAudioResult;
}

export async function fetchVoiceStatus(options?: {
  baseUrl?: string;
  bearerToken?: string;
}): Promise<{ ok: true; voice: import('@workbench/shared').VoiceSttPublicView }> {
  const targetUrl =
    options?.baseUrl !== undefined && options.baseUrl !== ''
      ? resolveApiTargetUrl('/api/voice/status', options.baseUrl)
      : resolveApiTargetUrl('/api/voice/status');
  if (!targetUrl) {
    throw new ApiError(503, 'standalone_origin_missing', '侧车地址缺失或无效，已停止语音状态请求');
  }
  if (options?.bearerToken) {
    const res = await fetch(targetUrl, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${options.bearerToken}`,
      },
      credentials: 'omit',
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      throw new ApiError(res.status, String(data?.code ?? `http_${res.status}`), String(data?.error ?? '获取语音配置失败'));
    }
    return data as { ok: true; voice: import('@workbench/shared').VoiceSttPublicView };
  }
  return apiFetch(targetUrl);
}

export async function saveVoiceSettings(patch: {
  enabled?: boolean;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  language?: string;
  hotwordCorrection?: boolean;
  captureAutoSubmit?: boolean;
  clearSecret?: boolean;
  clearAll?: boolean;
}): Promise<{ ok: true; voice: import('@workbench/shared').VoiceSttPublicView }> {
  return apiFetch('/api/voice/settings', {
    method: 'PUT',
    body: patch,
  });
}

export async function testVoiceConnection(draft?: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  language?: string;
}): Promise<{ ok: boolean; latencyMs: number; stage: string; message: string; code?: string }> {
  return apiFetch('/api/voice/test', {
    method: 'POST',
    body: draft ?? {},
  });
}
