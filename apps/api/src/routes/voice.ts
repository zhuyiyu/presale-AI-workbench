import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { can, isRestrictedTokenActor, type VoiceSttPublicView } from '@workbench/shared';
import {
  fetchPinnedOutbound,
  validateOutboundUrl,
  validateOutboundUrlResolved,
  type OutboundUrlPolicy,
} from '../ai/local-agent-bridge.js';
import type { RelayBridge } from '../ai/relay-bridge.js';
import type { AuthEnv } from '../auth/middleware.js';
import { nowIso } from '../db/client.js';
import { listVisibleProjects, safeJsonParse } from '../db/repositories.js';
import type { SseHub } from '../sse/hub.js';
import { createRelayAuthorizer, resolveEffectiveModelFromChannel } from './workspace-shared.js';

export interface VoiceSttStoredConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  language: string;
  hotwordCorrection: boolean;
  captureAutoSubmit: boolean;
}

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10MB
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/flac',
  'audio/aac',
  'video/webm',
]);
const ALLOWED_AUDIO_EXTENSIONS = new Set([
  '.webm',
  '.ogg',
  '.mp4',
  '.m4a',
  '.mp3',
  '.mpeg',
  '.wav',
  '.flac',
  '.aac',
]);

export function defaultVoiceSttConfig(): VoiceSttStoredConfig {
  return {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: 'whisper-1',
    language: 'zh-CN',
    hotwordCorrection: false,
    captureAutoSubmit: false,
  };
}

export function maskSecretKey(rawKey: string): string {
  const key = rawKey.trim();
  if (!key) return '';
  if (key.length >= 8) {
    return `${key.slice(0, 3)}••••${key.slice(-4)}`;
  }
  return '••••auth';
}

export function sanitizeVoiceError(message: string, secrets: string[] = []): string {
  let out = message || '请求失败';
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed && trimmed.length >= 4) {
      out = out.split(trimmed).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/sk-[A-Za-z0-9_-]{6,}/gi, '[REDACTED]');
  out = out.replace(/https?:\/\/\S+/gi, '[REDACTED]');
  out = out.replace(/(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|opt|etc|root|private)\/)[^\s'"，。;；]+/g, '[路径已隐藏]');
  return out;
}

export function normalizeVoiceBaseUrl(raw: unknown, policy?: OutboundUrlPolicy): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (policy) {
    const checked = validateOutboundUrl(trimmed, policy, { stripTrailingSlash: true });
    return checked.ok ? checked.normalized : '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password) return '';
    if (parsed.hash || parsed.search) return '';
    if (!parsed.host) return '';
    const normalized = parsed.toString().replace(/\/+$/, '');
    return normalized || `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

export function normalizeVoiceSttConfig(
  raw: unknown,
  policy?: OutboundUrlPolicy
): VoiceSttStoredConfig {
  const def = defaultVoiceSttConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return def;
  const obj = raw as Record<string, unknown>;
  const baseUrl = normalizeVoiceBaseUrl(obj.baseUrl, policy);
  const apiKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';
  const model =
    typeof obj.model === 'string' && obj.model.trim()
      ? obj.model.trim().slice(0, 120)
      : def.model;
  const languageRaw = typeof obj.language === 'string' ? obj.language.trim() : '';
  const language = ['zh-CN', 'zh', 'auto', 'en'].includes(languageRaw) ? languageRaw : def.language;
  const configured = Boolean(baseUrl && apiKey);
  return {
    enabled: configured && Boolean(obj.enabled),
    baseUrl,
    apiKey,
    model,
    language,
    hotwordCorrection: Boolean(obj.hotwordCorrection),
    captureAutoSubmit: Boolean(obj.captureAutoSubmit),
  };
}

export function readVoiceSttConfig(db: DatabaseSync, userId: string): VoiceSttStoredConfig {
  const row = db
    .prepare("SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'voice_stt'")
    .get(userId) as { value_json: string } | undefined;
  if (!row) return defaultVoiceSttConfig();
  const parsed = safeJsonParse<unknown>(row.value_json, null);
  return normalizeVoiceSttConfig(parsed);
}

export function toPublicVoiceSttConfig(cfg: VoiceSttStoredConfig): VoiceSttPublicView {
  const configured = Boolean(cfg.baseUrl.trim() && cfg.apiKey.trim());
  return {
    configured,
    enabled: configured && Boolean(cfg.enabled),
    baseUrl: cfg.baseUrl,
    hasApiKey: Boolean(cfg.apiKey.trim()),
    apiKeyMask: maskSecretKey(cfg.apiKey),
    model: cfg.model,
    language: cfg.language,
    hotwordCorrection: Boolean(cfg.hotwordCorrection),
    captureAutoSubmit: Boolean(cfg.captureAutoSubmit),
  };
}

export function saveVoiceSttConfig(
  db: DatabaseSync,
  userId: string,
  patch: {
    enabled?: boolean;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    language?: string;
    hotwordCorrection?: boolean;
    captureAutoSubmit?: boolean;
    clearSecret?: boolean;
    clearAll?: boolean;
  },
  outboundPolicy: OutboundUrlPolicy = {}
): { config: VoiceSttStoredConfig; publicView: VoiceSttPublicView } {
  const existing = readVoiceSttConfig(db, userId);

  let nextBaseUrl = existing.baseUrl;
  if (patch.clearAll) {
    nextBaseUrl = '';
  } else if (patch.baseUrl !== undefined) {
    const rawUrl = String(patch.baseUrl).trim();
    if (rawUrl === '') {
      nextBaseUrl = '';
    } else {
      const checked = validateOutboundUrl(rawUrl, outboundPolicy, { stripTrailingSlash: true });
      if (!checked.ok) {
        throw new Error(`无效的 STT API 地址：${checked.reason}`);
      }
      nextBaseUrl = checked.normalized;
    }
  }

  const providedNewKey =
    !patch.clearSecret &&
    !patch.clearAll &&
    typeof patch.apiKey === 'string' &&
    patch.apiKey.trim() !== '';
  let nextApiKey = existing.apiKey;
  if (patch.clearSecret || patch.clearAll) {
    nextApiKey = '';
  } else if (providedNewKey) {
    nextApiKey = String(patch.apiKey).trim();
  }

  if (nextBaseUrl) {
    const finalChecked = validateOutboundUrl(nextBaseUrl, outboundPolicy, {
      stripTrailingSlash: true,
    });
    if (!finalChecked.ok) {
      throw new Error(`无效的 STT API 地址：${finalChecked.reason}`);
    }
    nextBaseUrl = finalChecked.normalized;
  }
  if (!nextBaseUrl) {
    // Clearing or disabling the bound STT address immediately drops any unbound secret.
    nextApiKey = '';
  }
  const previousRaw = existing.baseUrl.trim();
  const previousChecked = previousRaw
    ? validateOutboundUrl(previousRaw, outboundPolicy, { stripTrailingSlash: true })
    : null;
  const previousInvalid = Boolean(previousRaw && previousChecked && !previousChecked.ok);
  const previousBase =
    previousChecked && previousChecked.ok ? previousChecked.normalized : previousRaw;
  if (
    nextBaseUrl &&
    existing.apiKey &&
    (previousInvalid || previousBase !== nextBaseUrl) &&
    !providedNewKey &&
    !patch.clearSecret &&
    !patch.clearAll
  ) {
    throw new Error('STT 地址已变更，请重新填写 API 密钥');
  }

  const nextModel =
    typeof patch.model === 'string' && patch.model.trim()
      ? patch.model.trim().slice(0, 120)
      : existing.model || 'whisper-1';

  const nextLanguage =
    typeof patch.language === 'string' && ['zh-CN', 'zh', 'auto', 'en'].includes(patch.language.trim())
      ? patch.language.trim()
      : existing.language || 'zh-CN';

  const configured = Boolean(nextBaseUrl && nextApiKey);
  const nextEnabled =
    patch.clearSecret || patch.clearAll
      ? false
      : configured
        ? patch.enabled !== undefined
          ? Boolean(patch.enabled)
          : existing.enabled
        : false;

  const nextConfig: VoiceSttStoredConfig = {
    enabled: nextEnabled,
    baseUrl: nextBaseUrl,
    apiKey: nextApiKey,
    model: nextModel,
    language: nextLanguage,
    hotwordCorrection:
      patch.hotwordCorrection !== undefined
        ? Boolean(patch.hotwordCorrection)
        : existing.hotwordCorrection,
    captureAutoSubmit:
      patch.captureAutoSubmit !== undefined
        ? Boolean(patch.captureAutoSubmit)
        : existing.captureAutoSubmit,
  };

  const ts = nowIso();
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, 'voice_stt', ?, ?)
     ON CONFLICT(user_id, setting_key)
     DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(userId, JSON.stringify(nextConfig), ts);

  return {
    config: nextConfig,
    publicView: toPublicVoiceSttConfig(nextConfig),
  };
}

/**
 * Generates a minimal valid 0.3s 16kHz mono 16-bit PCM WAV buffer for STT connectivity probes.
 */
function buildSilentWavBuffer(): ArrayBuffer {
  const sampleRate = 16000;
  const numSamples = Math.floor(sampleRate * 0.3);
  const dataSize = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  return buf;
}

function normalizeMime(rawMime: string): string {
  return rawMime.split(';')[0]!.trim().toLowerCase();
}

function extFromMime(mime: string): string {
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('flac')) return 'flac';
  return 'webm';
}

export interface CreateVoiceRoutesOptions {
  db: DatabaseSync;
  relayBridge?: RelayBridge;
  sseHub?: SseHub;
  fetchImpl?: typeof fetch;
  outboundPolicy?: OutboundUrlPolicy;
}

export function createVoiceRoutes(options: CreateVoiceRoutesOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db } = options;
  const fetchImpl = options.fetchImpl;
  const outboundPolicy = options.outboundPolicy ?? {};
  const outboundFetch = (
    url: string,
    init: RequestInit,
    resolvedAddresses: string[]
  ): Promise<Response> => {
    if (fetchImpl) return fetchImpl(url, init);
    const headers: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }
    return fetchPinnedOutbound(
      url,
      {
        method: init.method,
        headers,
        body:
          init.body instanceof FormData || typeof init.body === 'string'
            ? init.body
            : null,
        signal: init.signal ?? undefined,
      },
      resolvedAddresses
    );
  };

  app.get('/status', (c) => {
    const actor = c.get('actor');
    const cfg = readVoiceSttConfig(db, actor.userId);
    const pub = toPublicVoiceSttConfig(cfg);
    if (isRestrictedTokenActor(actor)) {
      // Minimal availability projection: never expose endpoint address or key mask.
      return c.json({
        ok: true,
        voice: {
          configured: pub.configured,
          enabled: pub.enabled,
        },
      });
    }
    return c.json({ ok: true, voice: pub });
  });

  app.put('/settings', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'guest' || !can(actor, 'settings.update')) {
      return c.json(
        { ok: false, code: 'forbidden', error: '当前账号或令牌无权修改语音配置' },
        403
      );
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return c.json({ ok: false, code: 'validation_error', error: '请求体必须为 JSON 对象' }, 400);
    }
    try {
      const saved = saveVoiceSttConfig(db, actor.userId, {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        language: typeof body.language === 'string' ? body.language : undefined,
        hotwordCorrection:
          typeof body.hotwordCorrection === 'boolean' ? body.hotwordCorrection : undefined,
        captureAutoSubmit:
          typeof body.captureAutoSubmit === 'boolean' ? body.captureAutoSubmit : undefined,
        clearSecret: Boolean(body.clearSecret),
        clearAll: Boolean(body.clearAll),
      }, outboundPolicy);
      const updatedAt = nowIso();
      if (options.sseHub) {
        const settingEvent = {
          type: 'mutation' as const,
          actionName: 'user.settings.update',
          entityType: 'settings',
          entityId: `${actor.userId}:voice_stt`,
          projectId: null,
          actorId: actor.userId,
          timestamp: updatedAt,
          settingKey: 'voice_stt',
          updatedAt,
        };
        options.sseHub.broadcastToUsers([actor.userId], settingEvent);
      }
      return c.json({ ok: true, voice: saved.publicView });
    } catch (err) {
      return c.json(
        {
          ok: false,
          code: 'validation_error',
          error: err instanceof Error ? err.message : '保存语音配置失败',
        },
        400
      );
    }
  });

  app.post('/test', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'guest' || !can(actor, 'settings.update')) {
      return c.json(
        { ok: false, code: 'forbidden', error: '当前账号或令牌无权修改语音配置' },
        403
      );
    }
    const stored = readVoiceSttConfig(db, actor.userId);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

    const draftBaseRaw =
      typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : '';
    let baseUrl = stored.baseUrl;
    if (draftBaseRaw) {
      const checked = validateOutboundUrl(draftBaseRaw, outboundPolicy, {
        stripTrailingSlash: true,
      });
      if (!checked.ok) {
        return c.json(
          {
            ok: false,
            code: 'validation_error',
            stage: 'validation',
            latencyMs: 0,
            message: `无效的 STT API 地址：${checked.reason}`,
          },
          400
        );
      }
      baseUrl = checked.normalized;
    }
    const draftApiKey =
      typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : '';
    const previousRaw = stored.baseUrl.trim();
    const previousChecked = previousRaw
      ? validateOutboundUrl(previousRaw, outboundPolicy, { stripTrailingSlash: true })
      : null;
    const previousInvalid = Boolean(previousRaw && previousChecked && !previousChecked.ok);
    const previousBase =
      previousChecked && previousChecked.ok ? previousChecked.normalized : previousRaw;
    if (
      stored.apiKey &&
      baseUrl &&
      draftBaseRaw &&
      (previousInvalid || baseUrl !== previousBase) &&
      !draftApiKey
    ) {
      return c.json(
        {
          ok: false,
          code: 'validation_error',
          stage: 'validation',
          latencyMs: 0,
          message: 'STT 地址已变更，请重新填写 API 密钥',
        },
        400
      );
    }
    const apiKey = draftApiKey || stored.apiKey;
    const model =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : stored.model || 'whisper-1';
    const language =
      typeof body.language === 'string' && body.language.trim()
        ? body.language.trim()
        : stored.language || 'zh-CN';

    if (!baseUrl || !apiKey) {
      return c.json(
        {
          ok: false,
          code: 'stt_not_configured',
          stage: 'validation',
          latencyMs: 0,
          message: '请先填写有效的 STT API 地址与密钥',
        },
        400
      );
    }

    const resolvedCheck = await validateOutboundUrlResolved(baseUrl, outboundPolicy, {
      stripTrailingSlash: true,
    });
    if (!resolvedCheck.ok) {
      return c.json(
        {
          ok: false,
          code: 'validation_error',
          stage: 'validation',
          latencyMs: 0,
          message: `无效的 STT API 地址：${resolvedCheck.reason}`,
        },
        400
      );
    }
    baseUrl = resolvedCheck.normalized;

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const modelsUrl = `${baseUrl}/models`;
      const res = await outboundFetch(
        modelsUrl,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
          redirect: 'error',
        },
        resolvedCheck.resolvedAddresses
      );

      if (res.ok) {
        return c.json({
          ok: true,
          latencyMs: Date.now() - startedAt,
          stage: 'models',
          message: '语音转写服务连接测试通过',
        });
      }

      if (res.status === 401 || res.status === 403) {
        return c.json(
          {
            ok: false,
            code: 'auth_failed',
            latencyMs: Date.now() - startedAt,
            stage: 'models',
            message: `鉴权失败（HTTP ${res.status}），请检查 API 密钥`,
          },
          200
        );
      }

      // Fallback probe: some OpenAI-compatible STT endpoints omit /models (404/405)
      if (res.status === 404 || res.status === 405) {
        const wav = buildSilentWavBuffer();
        const form = new FormData();
        form.append('file', new Blob([wav], { type: 'audio/wav' }), 'probe.wav');
        form.append('model', model);
        if (language && language !== 'auto') {
          form.append('language', language.split('-')[0] || 'zh');
        }
        const probeRes = await outboundFetch(
          `${baseUrl}/audio/transcriptions`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
            signal: controller.signal,
            redirect: 'error',
          },
          resolvedCheck.resolvedAddresses
        );
        if (probeRes.ok) {
          return c.json({
            ok: true,
            latencyMs: Date.now() - startedAt,
            stage: 'transcriptions',
            message: '语音转写端点连通性测试通过',
          });
        }
        return c.json(
          {
            ok: false,
            code: 'upstream_error',
            latencyMs: Date.now() - startedAt,
            stage: 'transcriptions',
            message: sanitizeVoiceError(`转写端点返回 HTTP ${probeRes.status}`, [apiKey, baseUrl]),
          },
          200
        );
      }

      return c.json(
        {
          ok: false,
          code: 'upstream_error',
          latencyMs: Date.now() - startedAt,
          stage: 'models',
          message: sanitizeVoiceError(`上游服务返回 HTTP ${res.status}`, [apiKey, baseUrl]),
        },
        200
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json(
        {
          ok: false,
          code: 'network_error',
          latencyMs: Date.now() - startedAt,
          stage: 'connect',
          message: sanitizeVoiceError(`无法连接转写服务：${msg}`, [apiKey, baseUrl]),
        },
        200
      );
    } finally {
      clearTimeout(timer);
    }
  });

  return app;
}

export function createTranscribeHandler(options: CreateVoiceRoutesOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, relayBridge } = options;
  const fetchImpl = options.fetchImpl;
  const outboundPolicy = options.outboundPolicy ?? {};

  app.post('/transcribe', async (c) => {
    const actor = c.get('actor');
    const cfg = readVoiceSttConfig(db, actor.userId);
    const pub = toPublicVoiceSttConfig(cfg);
    if (!pub.configured || !pub.enabled) {
      return c.json(
        {
          ok: false,
          code: 'stt_not_configured',
          error: '语音输入未配置或未启用',
        },
        403
      );
    }
    const checkedUrl = await validateOutboundUrlResolved(cfg.baseUrl, outboundPolicy, {
      stripTrailingSlash: true,
    });
    if (!checkedUrl.ok) {
      return c.json(
        {
          ok: false,
          code: 'validation_error',
          error: sanitizeVoiceError(`语音转写服务地址无效：${checkedUrl.reason}`, [
            cfg.apiKey,
            cfg.baseUrl,
          ]),
        },
        400
      );
    }
    const baseUrl = checkedUrl.normalized;

    const totalStart = Date.now();
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return c.json(
        { ok: false, code: 'validation_error', error: '请以 multipart/form-data 上传音频文件' },
        400
      );
    }

    const fileEntry = formData.get('file');
    if (!fileEntry || typeof fileEntry === 'string') {
      return c.json({ ok: false, code: 'validation_error', error: '缺少音频文件字段 file' }, 400);
    }

    const fileBlob = fileEntry as File;
    if (fileBlob.size <= 0) {
      return c.json({ ok: false, code: 'validation_error', error: '音频文件为空' }, 400);
    }
    if (fileBlob.size > MAX_AUDIO_BYTES) {
      return c.json(
        { ok: false, code: 'file_too_large', error: '录音文件超过 10MB 限制' },
        413
      );
    }

    const rawMime = fileBlob.type || '';
    const normMime = normalizeMime(rawMime);
    if (normMime) {
      if (!ALLOWED_AUDIO_MIMES.has(normMime)) {
        return c.json(
          {
            ok: false,
            code: 'invalid_audio_mime',
            error: `不支持的音频格式：${normMime}`,
          },
          400
        );
      }
    } else {
      const nameLower =
        typeof fileBlob.name === 'string' ? fileBlob.name.trim().toLowerCase() : '';
      const dotIdx = nameLower.lastIndexOf('.');
      const ext = dotIdx >= 0 ? nameLower.slice(dotIdx) : '';
      if (!ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
        return c.json(
          {
            ok: false,
            code: 'invalid_audio_mime',
            error: '无法识别音频格式，请上传受支持的音频文件',
          },
          400
        );
      }
    }

    const modeRaw = formData.get('mode');
    const mode =
      modeRaw === 'capture' || modeRaw === 'agent_chat' || modeRaw === 'dictation'
        ? modeRaw
        : 'dictation';

    const upstreamForm = new FormData();
    const ext = extFromMime(normMime || 'audio/webm');
    const filename =
      typeof fileBlob.name === 'string' && fileBlob.name.includes('.')
        ? fileBlob.name
        : `recording.${ext}`;
    upstreamForm.append('file', fileBlob, filename);
    upstreamForm.append('model', cfg.model || 'whisper-1');
    if (cfg.language && cfg.language !== 'auto') {
      upstreamForm.append('language', cfg.language.split('-')[0] || 'zh');
    }

    const sttStart = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    let rawText = '';
    try {
      const upstreamHeaders: Record<string, string> = {
        Authorization: `Bearer ${cfg.apiKey}`,
      };
      const upstreamRes = fetchImpl
        ? await fetchImpl(`${baseUrl}/audio/transcriptions`, {
            method: 'POST',
            headers: upstreamHeaders,
            body: upstreamForm,
            signal: controller.signal,
            redirect: 'error',
          })
        : await fetchPinnedOutbound(
            `${baseUrl}/audio/transcriptions`,
            {
              method: 'POST',
              headers: upstreamHeaders,
              body: upstreamForm,
              signal: controller.signal,
            },
            checkedUrl.resolvedAddresses
          );

      if (!upstreamRes.ok) {
        const errBody = await upstreamRes.text().catch(() => '');
        return c.json(
          {
            ok: false,
            code: 'stt_upstream_error',
            error: sanitizeVoiceError(
              `语音转写服务失败（HTTP ${upstreamRes.status}）${errBody ? `：${errBody.slice(0, 120)}` : ''}`,
              [cfg.apiKey, cfg.baseUrl]
            ),
          },
          502
        );
      }

      const contentType = upstreamRes.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = (await upstreamRes.json().catch(() => ({}))) as { text?: unknown };
        rawText = typeof data.text === 'string' ? data.text.trim() : '';
      } else {
        rawText = (await upstreamRes.text()).trim();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json(
        {
          ok: false,
          code: 'stt_network_error',
          error: sanitizeVoiceError(`语音转写请求失败：${msg}`, [cfg.apiKey, cfg.baseUrl]),
        },
        502
      );
    } finally {
      clearTimeout(timer);
    }

    const sttLatencyMs = Date.now() - sttStart;
    let finalText = rawText;
    let corrected = false;

    // Optional hotword light correction (never for agent_chat, never leaks isolated projects, safe timeout)
    const hotwordPreAuth =
      cfg.hotwordCorrection && mode !== 'agent_chat' && rawText.length > 0 && relayBridge
        ? createRelayAuthorizer({
            db,
            actor,
            sessionId: c.get('sessionId'),
            scopeId: 'voice:hotword',
          })({ skipModelCheck: true, stage: 'dispatch' })
        : null;
    const hotwordActor = hotwordPreAuth?.ok ? (hotwordPreAuth.actor ?? actor) : null;
    const hotwordRoute =
      hotwordActor && relayBridge
        ? resolveEffectiveModelFromChannel(relayBridge, hotwordActor)
        : null;
    if (
      hotwordActor &&
      hotwordRoute &&
      relayBridge &&
      (hotwordRoute.source !== 'none' || relayBridge.isOnline(hotwordActor))
    ) {
      try {
        const visibleProjects = listVisibleProjects(db, hotwordActor, { forGlobalAi: true })
          .filter((p) => p.status !== 'archived' && p.ai_scope_policy !== 'isolated')
          .slice(0, 30);
        const hotwordAuthorize = createRelayAuthorizer({
          db,
          actor,
          sessionId: c.get('sessionId'),
          scopeId: 'voice:hotword',
          projectIds: visibleProjects.map((p) => p.id),
        });
        const hotwordModelAuth = hotwordAuthorize({ model: hotwordRoute.model, stage: 'dispatch' });
        if (!hotwordModelAuth.ok) {
          throw hotwordModelAuth.error ?? new Error('hotword_auth_denied');
        }
        const hotwords = visibleProjects
          .flatMap((p) => [p.name, p.client])
          .map((s) => s.trim())
          .filter(Boolean);
        const uniqueHotwords = [...new Set(hotwords)].slice(0, 30);

        const correctionPromise = relayBridge.ask({
          actor: hotwordActor,
          scopeId: 'voice:hotword',
          ...(hotwordRoute.model ? { model: hotwordRoute.model } : {}),
          authorize: hotwordAuthorize,
          messages: [
            {
              role: 'system',
              content:
                '你是中文语音转写轻纠错助手。只修正明显同音错别字、中英文专有名词大小写与标点，严禁扩写、删减或改写原意。只输出纠错后的纯文本，不要任何解释。',
            },
            {
              role: 'user',
              content: `${uniqueHotwords.length > 0 ? `参考工作台热词（仅在读音相近时选用）：${uniqueHotwords.join('、')}\n` : ''}待纠错原文：${rawText}`,
            },
          ],
          timeoutMs: 6_000,
        });

        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('hotword_timeout')), 6_000);
        });

        const candidate = (await Promise.race([correctionPromise, timeoutPromise])).trim();
        if (candidate && candidate.length <= rawText.length * 2 + 40) {
          finalText = candidate;
          corrected = candidate !== rawText;
        }
      } catch {
        // Silently degrade to rawText so voice dictation never blocks
        finalText = rawText;
        corrected = false;
      }
    }

    return c.json({
      ok: true,
      text: finalText,
      rawText,
      corrected,
      sttLatencyMs,
      totalLatencyMs: Date.now() - totalStart,
    });
  });

  return app;
}
