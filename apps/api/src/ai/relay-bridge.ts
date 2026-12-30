import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  can,
  isRestrictedTokenActor,
  resolveRelayCapabilityMode,
  type Actor,
  type AiChannelCapabilities,
  type AiChannelCatalogSnapshot,
  type AiChannelConnectedAgent,
  type AiChannelFeatureReason,
  type AiChannelFeatureState,
  type AiChannelFeatures,
  type AiChannelProtocolVersion,
  type AiChannelResolvedView,
  type AiChannelTurnResult,
  type AiStructuredSuggestionDto,
} from '@workbench/shared';
import { sha256Hex } from '../auth/crypto.js';
import { STANDALONE_OWNER_BINDING_KEY } from '../auth/service.js';
import { DomainError } from '../db/repositories.js';

export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_CHARS = 1_500_000;
export const MAX_TOTAL_IMAGE_CHARS = 3_500_000;
export const DEFAULT_ONLINE_WINDOW_MS = 75_000;
export const TASK_EXPIRY_GRACE_MS = 10_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 40_000;
export const SAFETY_CAP_MS = 600_000;
export const RELAY_INSTANCE_ID_RE = /^[A-Za-z0-9._-]{16,64}$/;
export const DEFAULT_AGENT_DISPLAY_NAME = '个人 Agent';

const ALLOWED_RELAY_STAGES = new Set([
  'queued',
  'dispatch',
  'context',
  'thinking',
  'memory_search',
  'history_search',
  'calling',
  'tool_query',
  'tool_loop',
  'replying',
  'generating',
  'done',
  'failed',
  'cancelled',
]);

/**
 * Maps channel-reported/internal stage values through a controlled enum whitelist.
 * Unknown or arbitrary text never reaches SQLite or SSE; it degrades to 'thinking'.
 */
export function normalizeRelayStage(raw: unknown): string {
  if (typeof raw !== 'string') return 'thinking';
  const normalized = raw.trim().toLowerCase();
  return ALLOWED_RELAY_STAGES.has(normalized) ? normalized : 'thinking';
}

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

export type RelayCapabilityMode = 'restricted' | 'work_assist' | 'learning_generate';

export interface MultimodalTextPart {
  type: 'text';
  text: string;
}

export interface MultimodalImagePart {
  type: 'image_url';
  image_url: { url: string };
}

export type ChatMessageContent = string | Array<MultimodalTextPart | MultimodalImagePart>;

export interface RelayChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: ChatMessageContent;
}

export interface StoredAttachmentMeta {
  type: 'image' | 'text_file';
  mime?: string;
  sizeBytes?: number;
  label?: string;
}

export interface RelayCatalogModel {
  id: string;
  label: string;
  group?: string;
  tags?: string[];
}

export interface RelayConnectedAgent {
  name: string;
  agentDisplayName?: string;
  driver: string;
  version?: string;
  host?: string;
  updatedAt?: string;
  protocolVersion?: AiChannelProtocolVersion;
  instanceId?: string;
  capabilities?: AiChannelCapabilities;
}

export interface RelayCatalog {
  defaultModel: string;
  models: RelayCatalogModel[];
  updatedAt: string;
  agent?: RelayConnectedAgent | null;
  protocolVersion?: AiChannelProtocolVersion;
  instanceId?: string | null;
}

export interface RelayDispatchPayload {
  id: string;
  session: string;
  userId: string;
  protocolVersion?: AiChannelProtocolVersion;
  responseFormat?: 'text' | 'structured';
  capabilityMode: RelayCapabilityMode;
  wbCapability: RelayCapabilityMode;
  wb_capability: RelayCapabilityMode;
  tools: 0 | 1;
  skipMemory: boolean;
  wbHostMemory: boolean;
  wb_host_memory: boolean;
  wbHostDocs: boolean;
  wb_host_docs: boolean;
  wbModel?: string;
  wb_model?: string;
  wbReasoning?: 'none' | 'low' | 'medium' | 'high';
  wb_reasoning?: 'none' | 'low' | 'medium' | 'high';
  wbQueryHint?: string;
  wb_query_hint?: string;
  wbProjectHint?: string;
  wb_project_hint?: string;
  messages: RelayChatMessage[];
}

export interface RelayProgressEvent {
  stage: string;
  detail: string;
  round?: number;
  elapsedMs?: number;
}

export interface RelayHeartbeatInput {
  id: string;
  session: string;
  instanceId?: string;
  stage?: string;
  detail?: string;
  elapsedMs?: number;
  round?: number;
}

export interface RelayHeartbeatResult {
  ok: true;
  cancel: boolean;
}

export interface RelayStructuredReplyInput {
  reply: string;
  suggestions?: unknown[];
}

export interface RelayReplyInput {
  id: string;
  session: string;
  instanceId?: string;
  text?: string;
  error?: string;
  structured?: RelayStructuredReplyInput;
}

export type RelayTaskAuthorizeStage = 'dispatch' | 'deliver' | 'local_start' | 'accept';

export interface RelayTaskAuthorizeResult {
  ok: boolean;
  actor?: Actor;
  allowHostMemory?: boolean;
  allowHostDocs?: boolean;
  error?: Error;
}

export type RelayTaskAuthorizeFn = (context: {
  model?: string;
  stage?: RelayTaskAuthorizeStage;
  skipModelCheck?: boolean;
}) => RelayTaskAuthorizeResult;

export interface RelayAskOptions {
  actor: Actor;
  scopeId: string;
  messages: RelayChatMessage[];
  requestedCapability?: RelayCapabilityMode;
  allowHostMemory?: boolean;
  allowHostDocs?: boolean;
  model?: string;
  reasoning?: 'none' | 'low' | 'medium' | 'high';
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: RelayProgressEvent) => void;
  onTaskCreated?: (id: string, session: string) => void;
  heartbeatTimeoutMs?: number;
  safetyCapMs?: number;
  queryHint?: string;
  projectHint?: string;
  preferStructured?: boolean;
  authorize?: RelayTaskAuthorizeFn;
  pinnedRoute?: {
    source: 'remote' | 'local';
    instanceId?: string | null;
    capabilityRevision?: number;
    configRevision?: string | null;
  };
}

type RelayTaskState = 'pending' | 'delivered' | 'done' | 'expired' | 'cancelled';

type TaskFinishOutcome =
  | { state: 'done'; result: AiChannelTurnResult }
  | { state: 'done' | 'expired' | 'cancelled'; error: Error; graceOnDelivered?: boolean };

interface QueuedRelayTask {
  id: string;
  payload: RelayDispatchPayload;
  enhanced: boolean;
  expectedInstanceId: string | null;
  instanceRevision: number;
  capabilityRevision: number;
  authorize?: RelayTaskAuthorizeFn;
  state: RelayTaskState;
  deliveredToInstanceId: string | null;
  deadlineAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  safetyTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  mode: 'legacy' | 'heartbeat';
  heartbeatTimeoutMs: number;
  createdAt: number;
  lastActivityAt: number;
  onProgress?: (progress: RelayProgressEvent) => void;
  removeAbortListener?: () => void;
  resolve: (result: AiChannelTurnResult) => void;
  reject: (err: Error) => void;
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null): void {
  const maybe = timer as unknown as { unref?: () => void } | null;
  if (maybe && typeof maybe.unref === 'function') {
    try {
      maybe.unref();
    } catch {
      // ignore
    }
  }
}

function createAbortError(): Error {
  const err = new Error('已手动停止');
  err.name = 'AbortError';
  return err;
}

export function sanitizeUpstreamErrorText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._:/+-]+/gi, 'Bearer [已脱敏]')
    .replace(/\b(?:sk|wba)[_-][A-Za-z0-9._-]+/g, '[已脱敏]')
    .replace(/\bhttps?:\/\/[^\s]+/gi, '[链接已隐藏]')
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|opt|etc|root|private)\/)[^\s'"]+/g, '[路径已隐藏]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

function sanitizeHint(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._:/+-]+/gi, 'Bearer [已脱敏]')
    .replace(/\b(?:sk|wba)[_-][A-Za-z0-9._-]+/g, '[已脱敏]')
    .replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/gi, '[图片]')
    .replace(/\bhttps?:\/\/[^\s]+/gi, '[链接已隐藏]')
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|opt|etc|root|private)\/)[^\s'"]+/g, '[路径已隐藏]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 600);
}

function normalizeDisplayName(raw: string | undefined | null): string {
  const cleaned = (typeof raw === 'string' ? raw : '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return DEFAULT_AGENT_DISPLAY_NAME;
  if (/https?:\/\/|file:\/\/|\/(?:home|Users|tmp|var|opt|etc|root|private)\/|[A-Za-z]:\\|\b(?:sk|wba)[_-][A-Za-z0-9._-]+/i.test(cleaned)) {
    return DEFAULT_AGENT_DISPLAY_NAME;
  }
  return cleaned.slice(0, 60);
}

function normalizeCapabilities(
  protocolVersion: AiChannelProtocolVersion,
  raw?: AiChannelCapabilities | null
): Required<Pick<AiChannelCapabilities, 'memory' | 'hostDocs' | 'structuredOutput'>> {
  if (protocolVersion !== '1.1' || !raw || typeof raw !== 'object') {
    return {
      memory: false,
      hostDocs: false,
      structuredOutput: false,
    };
  }
  return {
    memory: raw.memory === true,
    hostDocs: raw.hostDocs === true,
    structuredOutput: raw.structuredOutput === true,
  };
}

interface PendingWaiter {
  instanceId: string | null;
  signal?: AbortSignal;
  aborted: boolean;
  resolve: (task: RelayDispatchPayload | null) => void;
  timer: ReturnType<typeof setTimeout>;
  removeAbortListener?: () => void;
}

/**
 * Deterministic 64-hex per-user + per-scope session key for physical isolation across accounts.
 */
export function buildUserSessionKey(userId: string, scopeId: string): string {
  return sha256Hex(`wb-v3:${userId}:${scopeId}`);
}

/**
 * Server-enforced capability arbitration:
 * Non-super_admin (or restricted token) is UNCONDITIONALLY forced to 'restricted' (tools=0, skipMemory=true).
 */
export function resolveEffectiveRelayCapability(
  actor: Actor,
  requested?: RelayCapabilityMode
): { capabilityMode: RelayCapabilityMode; tools: 0 | 1; skipMemory: boolean } {
  const allowedMode = resolveRelayCapabilityMode(actor);
  if (allowedMode !== 'full') {
    return { capabilityMode: 'restricted', tools: 0, skipMemory: true };
  }
  const mode: RelayCapabilityMode =
    requested === 'work_assist' || requested === 'learning_generate' ? requested : 'restricted';
  if (mode === 'restricted') {
    return { capabilityMode: 'restricted', tools: 0, skipMemory: true };
  }
  return {
    capabilityMode: mode,
    tools: 1,
    skipMemory: false,
  };
}

function matchesImageMagic(mime: string, data: Buffer): boolean {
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
    const h = data.subarray(0, 6).toString('latin1');
    return h === 'GIF87a' || h === 'GIF89a';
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

/**
 * 4-layer multimodal image whitelist validation (count, single-image chars, total chars, MIME + magic bytes).
 * Returns safe attachment metadata for DB persistence (never persists raw base64 in chat_messages).
 */
export function validateAndSummarizeAttachments(
  imageDataUrls: string[],
  textAttachments: Array<{ label: string; text: string }> = []
): {
  validatedImageUrls: string[];
  attachmentMeta: StoredAttachmentMeta[];
} {
  if (imageDataUrls.length > MAX_IMAGES_PER_MESSAGE) {
    throw new DomainError(
      400,
      'validation_error',
      `Too many images: max ${MAX_IMAGES_PER_MESSAGE} per message`
    );
  }

  let totalChars = 0;
  const validatedImageUrls: string[] = [];
  const attachmentMeta: StoredAttachmentMeta[] = [];

  for (let i = 0; i < imageDataUrls.length; i += 1) {
    const url = imageDataUrls[i] ?? '';
    if (url.length > MAX_IMAGE_CHARS) {
      throw new DomainError(400, 'validation_error', `Image #${i + 1} exceeds max allowed size`);
    }
    totalChars += url.length;
    if (totalChars > MAX_TOTAL_IMAGE_CHARS) {
      throw new DomainError(400, 'validation_error', 'Total image payload exceeds max allowed size');
    }

    const match = IMAGE_DATA_URL_RE.exec(url);
    if (!match) {
      throw new DomainError(400, 'validation_error', `Image #${i + 1} must be png/jpeg/webp/gif data URL`);
    }
    const mime = match[1]!;
    const b64 = match[2]!;
    const buf = Buffer.from(b64, 'base64');
    if (buf.toString('base64') !== b64 || !matchesImageMagic(mime, buf)) {
      throw new DomainError(400, 'validation_error', `Image #${i + 1} failed magic-bytes verification`);
    }

    validatedImageUrls.push(url);
    attachmentMeta.push({
      type: 'image',
      mime: `image/${mime}`,
      sizeBytes: buf.length,
      label: `image-${i + 1}.${mime}`,
    });
  }

  for (const att of textAttachments) {
    attachmentMeta.push({
      type: 'text_file',
      sizeBytes: Buffer.byteLength(att.text, 'utf8'),
      label: att.label,
    });
  }

  return { validatedImageUrls, attachmentMeta };
}

/**
 * Strips any base64 data URLs before persisting or replaying chat history (Iron Rule 19).
 */
export function sanitizeHistoryMessageForReplay(content: string): string {
  return content.replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, '[已省略历史图片]');
}

export interface LocalFallbackAskOptions {
  userId?: string;
  actor?: Actor;
  messages: RelayChatMessage[];
  model?: string;
  reasoning?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LocalFallbackSnapshot {
  configured: boolean;
  config?: unknown;
  verified: boolean;
  fingerprint: string | null;
  catalog: RelayCatalog;
  connectedAgent: RelayConnectedAgent | null;
}

export interface LocalFallbackProvider {
  isConfigured(userIdOrActor?: string | Actor): boolean;
  isVerifiedForActor?(actor: Actor): boolean;
  clearVerification?(userId?: string): void;
  getConfigFingerprintForActor?(actor: Actor): string | null;
  getResolvedSnapshot?(actor: Actor): LocalFallbackSnapshot;
  getConnectedAgent(userIdOrActor?: string | Actor): RelayConnectedAgent | null;
  getCatalog(userIdOrActor?: string | Actor): RelayCatalog;
  ask(options: LocalFallbackAskOptions): Promise<string>;
  cancelAll?(): void;
  drain?(timeoutMs?: number): Promise<{ pending: number; drained: boolean; errors?: string[] }>;
}

export interface RelayChannelStatusNotice {
  ownerUserId: string | null;
  source: 'remote';
  online: boolean;
  reason: string;
}

export interface RelayBridgeOptions {
  onlineWindowMs?: number;
  defaultTimeoutMs?: number;
  defaultHeartbeatTimeoutMs?: number;
  now?: () => number;
  ownerUserId?: string | null;
  db?: DatabaseSync;
  localFallback?: LocalFallbackProvider | null;
}

function buildFeatureState(params: {
  online: boolean;
  configured: boolean;
  source: 'remote' | 'local' | 'none';
  protocolVersion: AiChannelProtocolVersion;
  canChat: boolean;
  isSuperAdmin: boolean;
  isOwner: boolean;
  isRestricted: boolean;
  limitAllowed: boolean;
  policyEnabled: boolean;
  agentSupported: boolean;
}): AiChannelFeatureState {
  const eligible =
    params.source === 'remote' &&
    params.canChat &&
    params.isSuperAdmin &&
    params.isOwner &&
    !params.isRestricted &&
    params.limitAllowed;
  const supported = params.source === 'remote' && params.protocolVersion === '1.1' && params.agentSupported;
  const enabled = params.policyEnabled;
  const effective = params.online && supported && eligible && enabled;

  let reason: AiChannelFeatureReason = 'ok';
  if (!params.configured && params.source === 'none') {
    reason = 'not_configured';
  } else if (!params.canChat) {
    reason = 'restricted_token';
  } else if (params.isRestricted) {
    reason = 'restricted_token';
  } else if (params.source === 'remote' && !params.isOwner) {
    reason = 'not_owner';
  } else if (!params.limitAllowed) {
    reason = 'limit_disabled';
  } else if (!params.online) {
    reason = 'offline';
  } else if (params.protocolVersion !== '1.1' || params.source !== 'remote') {
    reason = 'protocol_unsupported';
  } else if (!params.agentSupported) {
    reason = 'agent_unsupported';
  } else if (!enabled) {
    reason = 'policy_disabled';
  }

  return { supported, eligible, enabled, effective, reason };
}

/**
 * Unique AI channel bridge supporting protocol 1.0 (legacy compat) and 1.1 (lease, instanceId, capabilities, structured reply).
 * Enforces owner binding, single-source `resolveForActor`, unified `finish`, and clean local fallback lifecycle.
 */
export class RelayBridge {
  private readonly onlineWindowMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultHeartbeatTimeoutMs: number;
  private readonly explicitDefaultTimeout: boolean;
  private readonly now: () => number;
  private readonly fixedOwnerUserId: string | null | undefined;
  private readonly ownerDb: DatabaseSync | null;

  private lastAgentTakeAt = 0;
  private lastGraceUntil = 0;
  private protocolVersion: AiChannelProtocolVersion = '1.0';
  private activeInstanceId: string | null = null;
  private instanceRevision = 0;
  private capabilityRevision = 0;
  private localRouteRevision = 0;
  private closed = false;
  private declaredCapabilities = normalizeCapabilities('1.0');
  private catalog: RelayCatalog = { defaultModel: '', models: [], updatedAt: '' };
  private connectedAgent: RelayConnectedAgent | null = null;
  private localFallback: LocalFallbackProvider | null = null;
  private channelStatusListener: ((notice: RelayChannelStatusNotice) => void) | null = null;
  private readonly tasks = new Map<string, QueuedRelayTask>();
  private readonly localCancelMap = new Map<string, { userId: string; abort: (reason?: Error) => void }>();
  private readonly localPendingExecutions = new Set<Promise<void>>();
  private readonly cancelledTasks = new Map<string, { session: string; expiresAt: number; instanceId?: string | null }>();
  private readonly queue: QueuedRelayTask[] = [];
  private readonly waiters: PendingWaiter[] = [];

  constructor(options: RelayBridgeOptions = {}) {
    this.onlineWindowMs = options.onlineWindowMs ?? DEFAULT_ONLINE_WINDOW_MS;
    this.explicitDefaultTimeout = options.defaultTimeoutMs !== undefined;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? SAFETY_CAP_MS;
    this.defaultHeartbeatTimeoutMs = options.defaultHeartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    if (options.ownerUserId !== undefined) {
      this.fixedOwnerUserId = options.ownerUserId?.trim() || null;
    } else {
      const envOwner = process.env.WB_RELAY_OWNER_USER_ID?.trim();
      this.fixedOwnerUserId = envOwner ? envOwner : undefined;
    }
    this.ownerDb = options.db ?? null;
    this.localFallback = options.localFallback ?? null;
  }

  private resolveOwnerUserId(): string | null {
    if (this.fixedOwnerUserId !== undefined) return this.fixedOwnerUserId;
    if (!this.ownerDb) return null;
    try {
      const rows = this.ownerDb
        .prepare('SELECT value_json FROM user_settings WHERE setting_key = ?')
        .all(STANDALONE_OWNER_BINDING_KEY) as Array<{ value_json: string }>;
      if (rows.length !== 1) return null;
      const parsed = JSON.parse(rows[0]!.value_json) as unknown;
      const ownerUserId =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).ownerUserId
          : null;
      if (typeof ownerUserId !== 'string' || !ownerUserId.trim()) return null;
      const owner = this.ownerDb
        .prepare("SELECT id FROM users WHERE id = ? AND role = 'super_admin' AND status = 'active'")
        .get(ownerUserId.trim()) as { id: string } | undefined;
      return owner?.id ?? null;
    } catch {
      return null;
    }
  }

  setLocalFallback(provider: LocalFallbackProvider | null): void {
    this.localFallback = provider;
  }

  setChannelStatusListener(listener: ((notice: RelayChannelStatusNotice) => void) | null): void {
    this.channelStatusListener = listener;
  }

  private notifyRemoteChannelOnline(reason: 'catalog' | 'take' | 'heartbeat'): void {
    if (!this.channelStatusListener) return;
    try {
      this.channelStatusListener({
        ownerUserId: this.resolveOwnerUserId(),
        source: 'remote',
        online: true,
        reason,
      });
    } catch {
      // Observer failures must never break relay channel operations.
    }
  }

  private releaseWaitersForInstance(instanceId: string | null): void {
    for (const waiter of [...this.waiters]) {
      if (instanceId === null || waiter.instanceId === instanceId) {
        this.removeWaiter(waiter);
        waiter.resolve(null);
      }
    }
  }

  private cancelTasksForInstance(instanceId: string | null, reason: string): void {
    for (const task of [...this.queue]) {
      const match =
        instanceId === null ||
        task.expectedInstanceId === instanceId ||
        task.deliveredToInstanceId === instanceId;
      if (task.state === 'pending' && match) {
        this.finish(task, {
          state: 'cancelled',
          error: new DomainError(503, 'relay_offline', reason),
        });
      }
    }
    for (const task of [...this.tasks.values()]) {
      const match =
        instanceId === null ||
        task.expectedInstanceId === instanceId ||
        task.deliveredToInstanceId === instanceId;
      if ((task.state === 'pending' || task.state === 'delivered') && match) {
        this.finish(task, {
          state: 'cancelled',
          error: new DomainError(503, 'relay_offline', reason),
        });
      }
    }
  }

  private expireLeaseIfStale(): void {
    if (this.activeInstanceId && !this.isRemoteOnline()) {
      const expiredInstance = this.activeInstanceId;
      this.activeInstanceId = null;
      this.protocolVersion = '1.0';
      this.instanceRevision += 1;
      this.capabilityRevision += 1;
      this.declaredCapabilities = normalizeCapabilities('1.0');
      this.connectedAgent = null;
      this.releaseWaitersForInstance(expiredInstance);
      this.cancelTasksForInstance(expiredInstance, '个人 Agent 租约已过期，请重新发起');
      this.cancelUnclaimedEnhancedTasks('个人 Agent 租约已过期，请重新发起');
    }
  }

  private cancelUnclaimedEnhancedTasks(
    reason = '个人 Agent 能力授权已撤销，请重新发起',
    includeDelivered = true
  ): void {
    for (const task of [...this.queue]) {
      if (task.state === 'pending' && task.enhanced) {
        this.finish(task, {
          state: 'cancelled',
          error: new DomainError(503, 'relay_offline', reason),
        });
      }
    }
    if (includeDelivered) {
      for (const task of [...this.tasks.values()]) {
        if (task.state === 'delivered' && task.enhanced) {
          this.finish(task, {
            state: 'cancelled',
            error: new DomainError(503, 'relay_offline', reason),
          });
        }
      }
    }
  }

  private validateTaskBeforeDelivery(task: QueuedRelayTask): boolean {
    if (task.state !== 'pending') return false;
    if (this.now() >= task.deadlineAt) {
      this.finish(task, {
        state: 'expired',
        error: new DomainError(504, 'internal_error', 'AI relay channel timed out'),
        graceOnDelivered: false,
      });
      return false;
    }
    if (
      (task.expectedInstanceId !== null && task.expectedInstanceId !== this.activeInstanceId) ||
      (task.enhanced && task.capabilityRevision !== this.capabilityRevision)
    ) {
      this.finish(task, {
        state: 'cancelled',
        error: new DomainError(503, 'relay_offline', '个人 Agent 租约或能力已变更，请重新发起'),
      });
      return false;
    }
    if (task.authorize) {
      const auth = task.authorize({ model: task.payload.wbModel, stage: 'deliver' });
      if (
        !auth.ok ||
        (task.payload.wbHostMemory && auth.allowHostMemory === false) ||
        (task.payload.wbHostDocs && auth.allowHostDocs === false)
      ) {
        this.finish(task, {
          state: 'cancelled',
          error: auth.error ?? new DomainError(403, 'forbidden', '账号状态或授权已变更，任务已终止'),
        });
        return false;
      }
    }
    return true;
  }

  getCapabilityRevision(): number {
    return this.capabilityRevision;
  }

  getLocalRouteRevision(): number {
    return this.localRouteRevision;
  }

  getActiveInstanceId(): string | null {
    this.expireLeaseIfStale();
    return this.activeInstanceId;
  }

  private assertInstanceMatches(instanceId?: string): void {
    this.expireLeaseIfStale();
    const trimmed = instanceId?.trim() || '';
    if (!this.activeInstanceId) {
      // Only headless 1.0 consumption is permitted when no 1.1 lease is active.
      if (trimmed) {
        throw new DomainError(409, 'instance_mismatch', 'Relay instance ID is not active under current protocol');
      }
      return;
    }
    if (!trimmed || trimmed !== this.activeInstanceId) {
      throw new DomainError(409, 'instance_mismatch', 'Relay instance ID mismatch');
    }
  }

  private canInstanceDeliver(instanceId?: string | null): boolean {
    const trimmed = instanceId?.trim() || '';
    if (this.activeInstanceId) {
      return Boolean(trimmed) && trimmed === this.activeInstanceId;
    }
    return !trimmed;
  }

  private cancelInFlightLocalExecutions(reason: Error, userId?: string): void {
    for (const entry of [...this.localCancelMap.values()]) {
      if (!userId || entry.userId === userId) {
        entry.abort(reason);
      }
    }
  }

  /**
   * Unified route invalidation entry point: advances the monotonic local route revision
   * and immediately aborts affected in-flight local executions.
   */
  notifyRouteInvalidation(reason: string, userId?: string): void {
    this.localRouteRevision += 1;
    this.cancelInFlightLocalExecutions(new DomainError(409, 'route_changed', reason), userId);
  }

  /**
   * Called after a committed local agent configuration change so verification state
   * is invalidated and any in-flight local execution on the prior revision is aborted.
   */
  notifyLocalConfigChanged(userId?: string): void {
    if (this.localFallback?.clearVerification) {
      this.localFallback.clearVerification(userId);
    }
    this.notifyRouteInvalidation('本机 Agent 配置已变更，本机执行已取消', userId);
  }

  /**
   * Iron Rule 23: remote channel is online if a worker is currently waiting on /take,
   * polled recently within onlineWindowMs, OR has an active in-flight delivered task (now < deadlineAt).
   */
  isRemoteOnline(): boolean {
    const t = this.now();
    if (this.waiters.length > 0) return true;
    if (this.lastAgentTakeAt > 0 && t - this.lastAgentTakeAt < this.onlineWindowMs) return true;
    if (this.lastGraceUntil > 0 && t < this.lastGraceUntil) return true;
    for (const task of this.tasks.values()) {
      if (task.state === 'delivered' && t < task.deadlineAt) {
        return true;
      }
    }
    return false;
  }

  isOnline(actor?: Actor): boolean {
    return this.isRemoteOnline() || Boolean(this.localFallback?.isConfigured(actor));
  }

  getRemoteConnectedAgent(): RelayConnectedAgent | null {
    this.expireLeaseIfStale();
    return this.isRemoteOnline() && this.connectedAgent ? { ...this.connectedAgent } : null;
  }

  getRemoteCatalog(): RelayCatalog {
    this.expireLeaseIfStale();
    if (!this.isRemoteOnline()) {
      return {
        defaultModel: '',
        models: [],
        updatedAt: '',
        agent: null,
        protocolVersion: '1.0',
        instanceId: null,
      };
    }
    return {
      defaultModel: this.catalog.defaultModel,
      models: this.catalog.models.map((m) => ({
        ...m,
        tags: m.tags ? [...m.tags] : [],
      })),
      updatedAt: this.catalog.updatedAt,
      agent: this.connectedAgent ? { ...this.connectedAgent } : null,
      protocolVersion: this.protocolVersion,
      instanceId: this.activeInstanceId,
    };
  }

  getConnectedAgent(actor?: Actor): RelayConnectedAgent | null {
    this.expireLeaseIfStale();
    let agent: RelayConnectedAgent | null = null;
    if (this.isRemoteOnline() && this.connectedAgent) {
      agent = { ...this.connectedAgent };
    } else if (this.localFallback?.isConfigured(actor)) {
      agent = this.localFallback.getConnectedAgent(actor);
    } else {
      agent = null;
    }
    if (agent && actor && isRestrictedTokenActor(actor)) {
      const { host: _host, ...safe } = agent;
      return safe;
    }
    return agent;
  }

  getCatalog(actor?: Actor): RelayCatalog {
    this.expireLeaseIfStale();
    if (this.isRemoteOnline()) {
      return {
        defaultModel: this.catalog.defaultModel,
        models: this.catalog.models.map((m) => ({
          ...m,
          tags: m.tags ? [...m.tags] : [],
        })),
        updatedAt: this.catalog.updatedAt,
        agent: this.getConnectedAgent(actor),
        protocolVersion: this.protocolVersion,
        instanceId: this.activeInstanceId,
      };
    }
    if (this.localFallback?.isConfigured(actor)) {
      return this.localFallback.getCatalog(actor);
    }
    return {
      defaultModel: '',
      models: [],
      updatedAt: '',
      agent: null,
      protocolVersion: '1.0',
      instanceId: null,
    };
  }

  resolveForActor(actor: Actor): AiChannelResolvedView & { localSnapshot?: LocalFallbackSnapshot } {
    this.expireLeaseIfStale();
    const remoteOnline = this.isRemoteOnline();
    const localSnap = !remoteOnline && this.localFallback?.getResolvedSnapshot
      ? this.localFallback.getResolvedSnapshot(actor)
      : undefined;
    const localConfigured =
      !remoteOnline &&
      (localSnap ? localSnap.configured : Boolean(this.localFallback?.isConfigured(actor)));
    const isRestricted = isRestrictedTokenActor(actor);
    const isSuperAdmin = actor.role === 'super_admin';
    const ownerUserId = this.resolveOwnerUserId();
    const isOwner = Boolean(ownerUserId && actor.userId === ownerUserId);
    const canChat = (() => {
      try {
        return can(actor, 'ai.chat');
      } catch {
        return false;
      }
    })();

    const limitMemory = actor.aiLimits?.hostMemory !== false;
    const limitDocs = actor.aiLimits?.hostDocs !== false;
    const policyMemory = actor.aiPolicy.hostMemory === true;
    const policyDocs = actor.aiPolicy.hostDocs === true;

    if (remoteOnline) {
      const rawAgent = this.connectedAgent ? { ...this.connectedAgent } : null;
      const safeDisplayName = normalizeDisplayName(rawAgent?.agentDisplayName);
      const connectedAgent: AiChannelConnectedAgent | null = rawAgent
        ? {
            agentDisplayName: safeDisplayName,
            ...(rawAgent.version ? { version: rawAgent.version } : {}),
            protocolVersion: this.protocolVersion,
            ...(this.activeInstanceId ? { instanceId: this.activeInstanceId } : {}),
            capabilities: { ...this.declaredCapabilities },
          }
        : null;
      const catalog: AiChannelCatalogSnapshot = {
        defaultModel: this.catalog.defaultModel,
        models: this.catalog.models.map((m) => ({
          id: m.id,
          label: m.label,
          ...(m.group ? { group: m.group } : {}),
        })),
        agent: connectedAgent,
        protocolVersion: this.protocolVersion,
        instanceId: this.activeInstanceId,
        updatedAt: this.catalog.updatedAt || null,
      };
      const features: AiChannelFeatures = {
        memory: buildFeatureState({
          online: true,
          configured: true,
          source: 'remote',
          protocolVersion: this.protocolVersion,
          canChat,
          isSuperAdmin,
          isOwner,
          isRestricted,
          limitAllowed: limitMemory,
          policyEnabled: policyMemory,
          agentSupported: this.declaredCapabilities.memory,
        }),
        hostDocs: buildFeatureState({
          online: true,
          configured: true,
          source: 'remote',
          protocolVersion: this.protocolVersion,
          canChat,
          isSuperAdmin,
          isOwner,
          isRestricted,
          limitAllowed: limitDocs,
          policyEnabled: policyDocs,
          agentSupported: this.declaredCapabilities.hostDocs,
        }),
      };
      return {
        source: 'remote',
        configured: true,
        online: true,
        protocolVersion: this.protocolVersion,
        catalog,
        connectedAgent,
        agentDisplayName: safeDisplayName,
        features,
      };
    }

    if (localConfigured && this.localFallback) {
      const localCatalog = localSnap ? localSnap.catalog : this.localFallback.getCatalog(actor);
      const rawAgent = localSnap ? localSnap.connectedAgent : this.localFallback.getConnectedAgent(actor);
      const verified = localSnap
        ? localSnap.verified
        : this.localFallback.isVerifiedForActor
          ? this.localFallback.isVerifiedForActor(actor)
          : false;
      const fingerprint = localSnap
        ? localSnap.fingerprint
        : this.localFallback.getConfigFingerprintForActor
          ? this.localFallback.getConfigFingerprintForActor(actor)
          : null;
      const connectedAgent: AiChannelConnectedAgent | null = rawAgent
        ? {
            name: rawAgent.name,
            driver: rawAgent.driver,
            ...(rawAgent.version ? { version: rawAgent.version } : {}),
            ...(!isRestricted && rawAgent.host ? { host: rawAgent.host } : {}),
            protocolVersion: '1.0',
          }
        : null;
      const catalog: AiChannelCatalogSnapshot = {
        defaultModel: localCatalog.defaultModel,
        models: localCatalog.models.map((m) => ({
          id: m.id,
          label: m.label,
          ...(m.group ? { group: m.group } : {}),
        })),
        agent: connectedAgent,
        protocolVersion: '1.0',
        instanceId: null,
        updatedAt: localCatalog.updatedAt || null,
      };
      const features: AiChannelFeatures = {
        memory: buildFeatureState({
          online: verified,
          configured: true,
          source: 'local',
          protocolVersion: '1.0',
          canChat,
          isSuperAdmin,
          isOwner: false,
          isRestricted,
          limitAllowed: limitMemory,
          policyEnabled: policyMemory,
          agentSupported: false,
        }),
        hostDocs: buildFeatureState({
          online: verified,
          configured: true,
          source: 'local',
          protocolVersion: '1.0',
          canChat,
          isSuperAdmin,
          isOwner: false,
          isRestricted,
          limitAllowed: limitDocs,
          policyEnabled: policyDocs,
          agentSupported: false,
        }),
      };
      return {
        source: 'local',
        configured: true,
        online: verified,
        protocolVersion: '1.0',
        catalog,
        connectedAgent,
        agentDisplayName: normalizeDisplayName(connectedAgent?.agentDisplayName),
        features,
        localVerified: verified,
        localConfigFingerprint: fingerprint,
        ...(localSnap ? { localSnapshot: localSnap } : {}),
      };
    }

    const features: AiChannelFeatures = {
      memory: buildFeatureState({
        online: false,
        configured: false,
        source: 'none',
        protocolVersion: '1.0',
        canChat,
        isSuperAdmin,
        isOwner,
        isRestricted,
        limitAllowed: limitMemory,
        policyEnabled: policyMemory,
        agentSupported: false,
      }),
      hostDocs: buildFeatureState({
        online: false,
        configured: false,
        source: 'none',
        protocolVersion: '1.0',
        canChat,
        isSuperAdmin,
        isOwner,
        isRestricted,
        limitAllowed: limitDocs,
        policyEnabled: policyDocs,
        agentSupported: false,
      }),
    };
    return {
      source: 'none',
      configured: false,
      online: false,
      protocolVersion: '1.0',
      catalog: {
        defaultModel: '',
        models: [],
        agent: null,
        protocolVersion: '1.0',
        instanceId: null,
        updatedAt: null,
      },
      connectedAgent: null,
      agentDisplayName: DEFAULT_AGENT_DISPLAY_NAME,
      features,
    };
  }

  updateCatalog(input: {
    defaultModel?: string;
    models?: RelayCatalogModel[];
    agent?: Omit<RelayConnectedAgent, 'updatedAt'> | null;
    protocolVersion?: AiChannelProtocolVersion;
    instanceId?: string | null;
    capabilities?: AiChannelCapabilities | null;
    headerInstanceId?: string;
  }): RelayCatalog {
    this.expireLeaseIfStale();
    const headerId = input.headerInstanceId?.trim() || undefined;
    const bodyId =
      typeof input.instanceId === 'string' && input.instanceId.trim()
        ? input.instanceId.trim()
        : undefined;
    const hadActive11Lease = Boolean(this.activeInstanceId);
    const hadActive10Lease = !hadActive11Lease && this.isRemoteOnline();

    if (input.agent === null) {
      // 注销归属仲裁（WB-040 B）：expireLeaseIfStale 已在入口以同一时钟收敛过期 1.1 租约，
      // 此处在同一同步临界区内先判定归属，再于同一同步段内完成释放（检查与释放之间无异步让出）。
      if (hadActive11Lease) {
        if (!headerId || headerId !== this.activeInstanceId) {
          throw new DomainError(409, 'instance_mismatch', 'Active 1.1 lease requires matching X-WB-Instance header to revoke');
        }
      } else if (hadActive10Lease && headerId) {
        // 活跃 1.0 租约没有实例标识：任何携带实例头的注销（即使匹配已过期前任实例）一律拒绝，
        // 不释放现任租约、不取消其任务、不延长原到期点。
        throw new DomainError(409, 'lease_conflict', 'Active 1.0 lease has not expired yet; unregister with an instance header is rejected');
      } else if (!hadActive10Lease) {
        const releasableResources =
          this.waiters.length > 0 || this.queue.length > 0 || this.tasks.size > 0;
        if (!releasableResources) {
          // 无有效持有者且无待释放资源：幂等空操作，不刷新在线时间。
          return this.getRemoteCatalog();
        }
      }
      const revokedInstance = this.activeInstanceId;
      this.connectedAgent = null;
      this.activeInstanceId = null;
      this.protocolVersion = '1.0';
      this.instanceRevision += 1;
      this.capabilityRevision += 1;
      this.declaredCapabilities = normalizeCapabilities('1.0');
      this.releaseWaitersForInstance(revokedInstance);
      this.releaseWaitersForInstance(null);
      this.cancelTasksForInstance(revokedInstance, '个人 Agent 已注销，任务已终止');
      this.cancelTasksForInstance(null, '个人 Agent 已注销，任务已终止');
      this.cancelUnclaimedEnhancedTasks('个人 Agent 已注销，能力授权已撤销');
      this.lastAgentTakeAt = 0;
      this.lastGraceUntil = 0;
      this.catalog = {
        defaultModel: '',
        models: [],
        updatedAt: new Date(this.now()).toISOString(),
      };
      return this.getRemoteCatalog();
    }

    if (input.agent === undefined && hadActive11Lease) {
      if (!headerId || headerId !== this.activeInstanceId) {
        throw new DomainError(409, 'instance_mismatch', 'Active 1.1 lease requires matching X-WB-Instance header');
      }
    } else if (input.agent !== undefined) {
      const nextProtocol: AiChannelProtocolVersion =
        input.protocolVersion === '1.1' ? '1.1' : '1.0';
      if (nextProtocol === '1.1') {
        if (hadActive11Lease && (!headerId || headerId !== this.activeInstanceId)) {
          throw new DomainError(409, 'instance_mismatch', 'Active 1.1 lease requires matching X-WB-Instance header');
        }
        if (!headerId || !bodyId) {
          throw new DomainError(400, 'validation_error', 'Protocol 1.1 requires both X-WB-Instance header and agent.instanceId');
        }
        if (!RELAY_INSTANCE_ID_RE.test(headerId) || !RELAY_INSTANCE_ID_RE.test(bodyId)) {
          throw new DomainError(400, 'validation_error', 'Protocol 1.1 requires a valid instanceId (16-64 chars)');
        }
        if (headerId !== bodyId) {
          throw new DomainError(409, 'instance_mismatch', 'Relay instanceId header/body mismatch');
        }
        if (hadActive10Lease) {
          throw new DomainError(409, 'lease_conflict', 'Active 1.0 lease has not expired yet; cannot switch to 1.1');
        }
        const nextCaps = normalizeCapabilities('1.1', input.capabilities);
        const prevInstance = this.activeInstanceId;
        const instanceChanged = prevInstance !== null && prevInstance !== headerId;
        const capsChanged =
          this.protocolVersion !== '1.1' ||
          this.activeInstanceId !== headerId ||
          this.declaredCapabilities.memory !== nextCaps.memory ||
          this.declaredCapabilities.hostDocs !== nextCaps.hostDocs ||
          this.declaredCapabilities.structuredOutput !== nextCaps.structuredOutput;
        this.activeInstanceId = headerId;
        this.protocolVersion = '1.1';
        this.declaredCapabilities = nextCaps;
        if (instanceChanged) {
          this.instanceRevision += 1;
          this.releaseWaitersForInstance(prevInstance);
          this.cancelTasksForInstance(prevInstance, '个人 Agent 实例已切换，旧任务已终止');
        }
        if (capsChanged) {
          this.capabilityRevision += 1;
          this.cancelUnclaimedEnhancedTasks('个人 Agent 能力变更，已取消未交付的增强任务');
        }
      } else {
        if (hadActive11Lease && (!headerId || headerId !== this.activeInstanceId)) {
          throw new DomainError(409, 'lease_conflict', 'Cannot downgrade active 1.1 lease from another instance');
        }
        if (hadActive11Lease) {
          const prevInstance = this.activeInstanceId;
          this.instanceRevision += 1;
          this.capabilityRevision += 1;
          this.releaseWaitersForInstance(prevInstance);
          this.cancelTasksForInstance(prevInstance, '个人 Agent 已降级为协议 1.0，旧任务已终止');
          this.cancelUnclaimedEnhancedTasks('个人 Agent 已降级为协议 1.0，已取消增强任务');
        }
        this.activeInstanceId = null;
        this.protocolVersion = '1.0';
        this.declaredCapabilities = normalizeCapabilities('1.0');
      }
    }

    const models = Array.isArray(input.models)
      ? input.models
          .filter((m) => m && typeof m.id === 'string' && m.id.trim().length > 0)
          .slice(0, 400)
          .map((m) => ({
            id: m.id.trim().slice(0, 200),
            label: (m.label || m.id).trim().slice(0, 200),
            group: (m.group ?? '').slice(0, 100),
            tags: Array.isArray(m.tags) ? m.tags.slice(0, 20).map((t) => String(t).slice(0, 64)) : [],
          }))
      : [];
    const defaultModel =
      typeof input.defaultModel === 'string' && input.defaultModel.trim()
        ? input.defaultModel.trim().slice(0, 200)
        : models[0]?.id ?? '';

    const wasRemoteOnline = this.isRemoteOnline();
    if (input.agent !== undefined) {
      const name = typeof input.agent.name === 'string' ? input.agent.name.trim() : '';
      const driver = typeof input.agent.driver === 'string' ? input.agent.driver.trim() : '';
      if (name && driver) {
        const sanitized: RelayConnectedAgent = {
          name: name.slice(0, 120),
          agentDisplayName: normalizeDisplayName(input.agent.agentDisplayName),
          driver: driver.slice(0, 80),
          updatedAt: new Date(this.now()).toISOString(),
          protocolVersion: this.protocolVersion,
          ...(this.activeInstanceId ? { instanceId: this.activeInstanceId } : {}),
          capabilities: { ...this.declaredCapabilities },
        };
        const version = typeof input.agent.version === 'string' ? input.agent.version.trim() : '';
        if (version) sanitized.version = version.slice(0, 64);
        const host = typeof input.agent.host === 'string' ? input.agent.host.trim() : '';
        if (host) sanitized.host = host.slice(0, 120);
        this.connectedAgent = sanitized;
      }
    }

    this.lastAgentTakeAt = this.now();
    this.catalog = {
      defaultModel,
      models,
      updatedAt: new Date(this.now()).toISOString(),
    };
    if (!wasRemoteOnline && this.isRemoteOnline()) {
      this.notifyRemoteChannelOnline('catalog');
    }
    if (!wasRemoteOnline || this.localCancelMap.size > 0) {
      this.notifyRouteInvalidation('远端个人 Agent 已上线，本机执行已取消');
    }
    return this.getRemoteCatalog();
  }

  private cleanupTaskResources(task: QueuedRelayTask): void {
    if (task.timer) clearTimeout(task.timer);
    task.timer = null;
    if (task.safetyTimer) clearTimeout(task.safetyTimer);
    task.safetyTimer = null;
    if (task.heartbeatTimer) clearTimeout(task.heartbeatTimer);
    task.heartbeatTimer = null;
    if (task.removeAbortListener) {
      try {
        task.removeAbortListener();
      } catch {
        // ignore
      }
      task.removeAbortListener = undefined;
    }
  }

  private armHeartbeatWatchdog(task: QueuedRelayTask): void {
    if (task.mode !== 'heartbeat') return;
    if (task.state !== 'pending' && task.state !== 'delivered') return;
    if (task.heartbeatTimer) clearTimeout(task.heartbeatTimer);
    const elapsed = this.now() - task.lastActivityAt;
    const remaining = Math.max(1, task.heartbeatTimeoutMs - elapsed);
    task.heartbeatTimer = setTimeout(() => {
      task.heartbeatTimer = null;
      if (task.state !== 'pending' && task.state !== 'delivered') return;
      if (this.now() - task.lastActivityAt >= task.heartbeatTimeoutMs) {
        this.finish(task, {
          state: 'expired',
          error: new DomainError(
            504,
            'heartbeat_timeout',
            `个人 Agent 通道超过 ${Math.max(1, Math.round(task.heartbeatTimeoutMs / 1000))} 秒无心跳响应，已判定断联，请重试`
          ),
          graceOnDelivered: false,
        });
      } else {
        this.armHeartbeatWatchdog(task);
      }
    }, remaining);
  }

  /**
   * Single settlement path for every relay task. Guarantees timers, listeners, queues, and callers settle at most once.
   */
  private finish(task: QueuedRelayTask, outcome: TaskFinishOutcome): boolean {
    if (task.state === 'done' || task.state === 'expired' || task.state === 'cancelled') {
      return false;
    }
    if (outcome.state === 'expired' && outcome.graceOnDelivered && task.state === 'delivered') {
      this.lastGraceUntil = Math.max(this.lastGraceUntil, this.now() + TASK_EXPIRY_GRACE_MS);
    }
    task.state = outcome.state;
    this.cleanupTaskResources(task);
    const idx = this.queue.indexOf(task);
    if (idx !== -1) this.queue.splice(idx, 1);
    this.tasks.delete(task.id);

    if (outcome.state === 'cancelled') {
      this.cancelledTasks.set(task.id, {
        session: task.payload.session,
        expiresAt: this.now() + 120_000,
        instanceId: task.deliveredToInstanceId ?? task.expectedInstanceId ?? null,
      });
      const cleanup = setTimeout(() => {
        this.cancelledTasks.delete(task.id);
      }, 120_000);
      unrefTimer(cleanup);
    }

    if ('result' in outcome) {
      task.resolve(outcome.result);
    } else {
      task.reject(outcome.error);
    }
    return true;
  }

  private removeWaiter(waiter: PendingWaiter): void {
    clearTimeout(waiter.timer);
    if (waiter.removeAbortListener) {
      try {
        waiter.removeAbortListener();
      } catch {
        // ignore
      }
      waiter.removeAbortListener = undefined;
    }
    const idx = this.waiters.indexOf(waiter);
    if (idx !== -1) this.waiters.splice(idx, 1);
  }

  /**
   * Dispatches a chat turn and returns either plain text or a negotiated structured reply.
   */
  askTurn(options: RelayAskOptions): Promise<AiChannelTurnResult> {
    if (this.closed) {
      return Promise.reject(new DomainError(503, 'relay_closed', 'Relay bridge is closed'));
    }
    this.expireLeaseIfStale();
    const pinned = options.pinnedRoute;
    const remoteOnline = this.isRemoteOnline();
    if (pinned?.source === 'local' && remoteOnline) {
      return Promise.reject(new DomainError(409, 'route_changed', '通道已切换，请重新发起本轮对话'));
    }
    if (pinned?.source === 'remote' && !remoteOnline) {
      return Promise.reject(new DomainError(503, 'relay_offline', '个人 Agent 通道已离线，请重新发起'));
    }
    if (pinned?.source === 'remote' && pinned.instanceId !== undefined && this.activeInstanceId !== (pinned.instanceId ?? null)) {
      return Promise.reject(new DomainError(409, 'route_changed', '个人 Agent 实例已切换，请重新发起'));
    }
    if (pinned?.source === 'remote' && pinned.capabilityRevision !== undefined && this.capabilityRevision !== pinned.capabilityRevision) {
      return Promise.reject(new DomainError(409, 'route_changed', '个人 Agent 能力已变更，请重新发起'));
    }
    const localConfigured = Boolean(this.localFallback?.isConfigured(options.actor));
    const willUseLocal = pinned?.source === 'local' || (!pinned && !remoteOnline && localConfigured);
    const defaultModelForRoute = willUseLocal
      ? (this.localFallback?.getCatalog(options.actor)?.defaultModel || '').trim()
      : (this.catalog.defaultModel || '').trim();
    const resolvedFinalModel = (options.model || defaultModelForRoute).trim();
    let effectiveActor = options.actor;
    let narrowedAllowHostMemory = options.allowHostMemory;
    let narrowedAllowHostDocs = options.allowHostDocs;
    if (options.authorize) {
      const dispatchAuth = options.authorize({
        model: resolvedFinalModel || undefined,
        stage: 'dispatch',
      });
      if (!dispatchAuth.ok) {
        return Promise.reject(
          dispatchAuth.error ?? new DomainError(403, 'forbidden', '账号状态或权限已变更，本轮已中止')
        );
      }
      if (dispatchAuth.actor) effectiveActor = dispatchAuth.actor;
      if (dispatchAuth.allowHostMemory === false) narrowedAllowHostMemory = false;
      if (dispatchAuth.allowHostDocs === false) narrowedAllowHostDocs = false;
      options = {
        ...options,
        actor: effectiveActor,
        allowHostMemory: narrowedAllowHostMemory,
        allowHostDocs: narrowedAllowHostDocs,
      };
    }
    const allowedModels = Array.isArray(options.actor.aiPolicy?.allowedModels)
      ? options.actor.aiPolicy.allowedModels.map((m) => String(m).trim()).filter(Boolean)
      : [];
    if (allowedModels.length > 0) {
      if (!resolvedFinalModel || !allowedModels.includes(resolvedFinalModel)) {
        return Promise.reject(new DomainError(403, 'model_not_allowed', '当前账号无权使用所选模型'));
      }
      options = { ...options, model: resolvedFinalModel };
    } else if (!options.model && resolvedFinalModel) {
      options = { ...options, model: resolvedFinalModel };
    }
    if (pinned?.source === 'local') {
      if (!localConfigured || !this.localFallback) {
        return Promise.reject(new DomainError(503, 'local_agent_unavailable', '本机 Agent 配置已失效，请重新发起'));
      }
      if (pinned.configRevision !== undefined) {
        const currentFp = this.localFallback.getConfigFingerprintForActor
          ? this.localFallback.getConfigFingerprintForActor(options.actor)
          : null;
        if (currentFp !== pinned.configRevision) {
          return Promise.reject(new DomainError(409, 'route_changed', '本机 Agent 配置已变更，请重新发起'));
        }
      }
    }
    const useLocal = pinned?.source === 'local' || (!pinned && !remoteOnline && localConfigured);
    if (useLocal && this.localFallback) {
      const id = randomUUID();
      const session = buildUserSessionKey(options.actor.userId, options.scopeId);
      const localCtrl = new AbortController();
      const expectedRouteRevision = this.localRouteRevision;
      const expectedFp =
        pinned?.source === 'local' && pinned.configRevision !== undefined
          ? pinned.configRevision
          : this.localFallback.getConfigFingerprintForActor
            ? this.localFallback.getConfigFingerprintForActor(options.actor)
            : null;
      if (options.signal?.aborted) {
        return Promise.reject(createAbortError());
      }
      let settled = false;
      let settleReject: ((err: Error) => void) | null = null;
      let settleResolve: ((val: AiChannelTurnResult) => void) | null = null;
      const finishLocal = (outcome: { ok: true; value: AiChannelTurnResult } | { ok: false; error: Error }) => {
        if (settled) return;
        settled = true;
        this.localCancelMap.delete(id);
        options.signal?.removeEventListener('abort', onExternalAbort);
        if (outcome.ok) settleResolve?.(outcome.value);
        else settleReject?.(outcome.error);
      };
      const abortLocal = (reason?: Error) => {
        localCtrl.abort();
        finishLocal({ ok: false, error: reason ?? createAbortError() });
      };
      const onExternalAbort = () => abortLocal(createAbortError());
      const resultPromise = new Promise<AiChannelTurnResult>((resolve, reject) => {
        settleResolve = resolve;
        settleReject = reject;
      });
      this.localCancelMap.set(id, {
        userId: options.actor.userId,
        abort: (reason?: Error) => abortLocal(reason ?? createAbortError()),
      });
      if (options.signal) {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      try {
        options.onTaskCreated?.(id, session);
      } catch {
        // observer failures must never break dispatch
      }
      // If onTaskCreated synchronously cancelled/aborted the task, never start the executor.
      if (settled || localCtrl.signal.aborted || options.signal?.aborted || this.closed) {
        finishLocal({ ok: false, error: createAbortError() });
        return resultPromise;
      }
      const timeoutBudget =
        options.timeoutMs !== undefined
          ? Math.max(1, options.timeoutMs)
          : Math.min(options.safetyCapMs ?? SAFETY_CAP_MS, 120_000);
      const execPromise = Promise.resolve()
        .then(() => {
          if (settled || localCtrl.signal.aborted || options.signal?.aborted || this.closed) {
            throw createAbortError();
          }
          if (this.localRouteRevision !== expectedRouteRevision || this.isRemoteOnline()) {
            throw new DomainError(409, 'route_changed', '通道或本机配置已变更，本机执行已取消');
          }
          if (options.authorize) {
            const startAuth = options.authorize({ model: options.model, stage: 'local_start' });
            if (!startAuth.ok) {
              throw startAuth.error ?? new DomainError(403, 'forbidden', '账号状态或权限已变更，本机执行已中止');
            }
          }
          return this.localFallback!.ask({
            userId: options.actor.userId,
            actor: options.actor,
            messages: options.messages,
            model: options.model,
            reasoning: options.reasoning,
            timeoutMs: timeoutBudget,
            signal: localCtrl.signal,
          });
        })
        .then(
          (text) => {
            try {
              if (localCtrl.signal.aborted || options.signal?.aborted || this.closed) {
                finishLocal({ ok: false, error: createAbortError() });
                return;
              }
              if (this.isRemoteOnline() || this.localRouteRevision !== expectedRouteRevision) {
                finishLocal({
                  ok: false,
                  error: new DomainError(409, 'route_changed', '通道或本机配置已变更，旧本机结果已丢弃'),
                });
                return;
              }
              if (expectedFp !== null && this.localFallback?.getConfigFingerprintForActor) {
                const currentFp = this.localFallback.getConfigFingerprintForActor(options.actor);
                if (currentFp !== expectedFp) {
                  finishLocal({
                    ok: false,
                    error: new DomainError(409, 'route_changed', '本机 Agent 配置已变更，结果已丢弃'),
                  });
                  return;
                }
              }
              if (options.authorize) {
                const acceptAuth = options.authorize({ model: options.model, stage: 'accept' });
                if (!acceptAuth.ok) {
                  finishLocal({
                    ok: false,
                    error: acceptAuth.error ?? new DomainError(403, 'forbidden', '账号状态或权限已变更，旧结果已丢弃'),
                  });
                  return;
                }
              }
              finishLocal({ ok: true, value: { kind: 'text', text } });
            } catch (err) {
              finishLocal({ ok: false, error: err instanceof Error ? err : new Error(String(err)) });
            }
          },
          (err) => {
            finishLocal({ ok: false, error: err instanceof Error ? err : new Error(String(err)) });
          }
        )
        .then(() => undefined, () => undefined);
      this.localPendingExecutions.add(execPromise);
      void execPromise.finally(() => {
        this.localPendingExecutions.delete(execPromise);
      });
      return resultPromise;
    }

    const { capabilityMode, tools, skipMemory } = resolveEffectiveRelayCapability(
      options.actor,
      options.requestedCapability
    );
    const ownerUserId = this.resolveOwnerUserId();
    const isOwner = Boolean(ownerUserId && options.actor.userId === ownerUserId);
    const is11 = this.protocolVersion === '1.1';
    let hostMemoryAllowed = false;
    let hostDocsAllowed = false;
    if (capabilityMode === 'work_assist' && isOwner && is11) {
      try {
        hostMemoryAllowed =
          options.allowHostMemory !== false &&
          this.declaredCapabilities.memory &&
          can(options.actor, 'ai.host_memory');
      } catch {
        hostMemoryAllowed = false;
      }
      try {
        hostDocsAllowed =
          options.allowHostDocs !== false &&
          this.declaredCapabilities.hostDocs &&
          can(options.actor, 'ai.host_docs');
      } catch {
        hostDocsAllowed = false;
      }
    }
    const hintsAllowed = hostMemoryAllowed || hostDocsAllowed;
    const queryHint = hintsAllowed ? sanitizeHint(options.queryHint) : undefined;
    const projectHint = hintsAllowed ? sanitizeHint(options.projectHint) : undefined;
    const responseFormat: 'text' | 'structured' =
      is11 && this.declaredCapabilities.structuredOutput && options.preferStructured !== false
        ? 'structured'
        : 'text';
    const enhanced = hostMemoryAllowed || hostDocsAllowed || responseFormat === 'structured';
    const expectedInstanceId = this.activeInstanceId;
    const taskCapRev = this.capabilityRevision;

    const session = buildUserSessionKey(options.actor.userId, options.scopeId);
    const id = randomUUID();
    const legacyTimeoutMs =
      options.timeoutMs ?? (this.explicitDefaultTimeout ? this.defaultTimeoutMs : undefined);
    const mode: 'legacy' | 'heartbeat' = legacyTimeoutMs !== undefined ? 'legacy' : 'heartbeat';
    const heartbeatTimeoutMs = Math.max(
      1,
      options.heartbeatTimeoutMs ?? this.defaultHeartbeatTimeoutMs
    );
    const totalBudgetMs =
      mode === 'legacy'
        ? Math.max(1, legacyTimeoutMs as number)
        : Math.max(1, options.safetyCapMs ?? SAFETY_CAP_MS);
    const createdAt = this.now();
    const deadlineAt = createdAt + totalBudgetMs;

    const payload: RelayDispatchPayload = {
      id,
      session,
      userId: options.actor.userId,
      ...(is11 ? { protocolVersion: '1.1' as const, responseFormat } : {}),
      capabilityMode,
      wbCapability: capabilityMode,
      wb_capability: capabilityMode,
      tools,
      skipMemory,
      wbHostMemory: hostMemoryAllowed,
      wb_host_memory: hostMemoryAllowed,
      wbHostDocs: hostDocsAllowed,
      wb_host_docs: hostDocsAllowed,
      ...(options.model ? { wbModel: options.model, wb_model: options.model } : {}),
      ...(options.reasoning ? { wbReasoning: options.reasoning, wb_reasoning: options.reasoning } : {}),
      ...(queryHint ? { wbQueryHint: queryHint, wb_query_hint: queryHint } : {}),
      ...(projectHint ? { wbProjectHint: projectHint, wb_project_hint: projectHint } : {}),
      messages: options.messages,
    };

    return new Promise<AiChannelTurnResult>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(createAbortError());
        return;
      }
      const task: QueuedRelayTask = {
        id,
        payload,
        enhanced,
        expectedInstanceId,
        instanceRevision: this.instanceRevision,
        capabilityRevision: taskCapRev,
        authorize: options.authorize,
        state: 'pending',
        deliveredToInstanceId: null,
        deadlineAt,
        timer: null,
        safetyTimer: null,
        heartbeatTimer: null,
        mode,
        heartbeatTimeoutMs,
        createdAt,
        lastActivityAt: createdAt,
        onProgress: options.onProgress,
        resolve,
        reject,
      };

      if (mode === 'legacy') {
        task.timer = setTimeout(() => {
          this.finish(task, {
            state: 'expired',
            error: new DomainError(504, 'internal_error', 'AI relay channel timed out'),
            graceOnDelivered: true,
          });
        }, totalBudgetMs);
      } else {
        task.safetyTimer = setTimeout(() => {
          this.finish(task, {
            state: 'expired',
            error: new DomainError(504, 'internal_error', '本次任务已达安全时长上限，请重试'),
            graceOnDelivered: false,
          });
        }, totalBudgetMs);
        this.armHeartbeatWatchdog(task);
      }

      if (options.signal) {
        const onAbort = () => {
          this.finish(task, { state: 'cancelled', error: createAbortError() });
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        task.removeAbortListener = () => {
          options.signal?.removeEventListener('abort', onAbort);
        };
      }

      this.tasks.set(id, task);
      try {
        options.onTaskCreated?.(id, session);
      } catch {
        // observer failures must never break dispatch
      }

      if (task.state !== 'pending' || this.closed || this.now() >= task.deadlineAt) {
        if (task.state === 'pending') {
          this.finish(task, {
            state: this.closed ? 'cancelled' : 'expired',
            error: this.closed
              ? new DomainError(503, 'relay_closed', 'Relay bridge is closed')
              : new DomainError(504, 'internal_error', 'AI relay channel timed out'),
            graceOnDelivered: false,
          });
        }
        return;
      }

      // Immediately deliver to a live, non-aborted matching waiter
      while (this.waiters.length > 0) {
        if (!this.validateTaskBeforeDelivery(task)) {
          return;
        }
        const waiter = this.waiters.shift()!;
        if (waiter.aborted || waiter.signal?.aborted) {
          this.removeWaiter(waiter);
          waiter.resolve(null);
          continue;
        }
        if (!this.canInstanceDeliver(waiter.instanceId)) {
          this.removeWaiter(waiter);
          waiter.resolve(null);
          continue;
        }
        this.removeWaiter(waiter);
        task.state = 'delivered';
        task.deliveredToInstanceId = waiter.instanceId;
        task.lastActivityAt = this.now();
        this.lastAgentTakeAt = this.now();
        this.armHeartbeatWatchdog(task);
        waiter.resolve(task.payload);
        return;
      }

      this.queue.push(task);
    });
  }

  /**
   * Backward-compatible plain-text dispatch.
   */
  ask(options: RelayAskOptions): Promise<string> {
    return this.askTurn({ ...options, preferStructured: false }).then((turn) =>
      turn.kind === 'structured' ? turn.reply : turn.text
    );
  }

  /**
   * Worker polls /take to claim the next queued task (long-poll up to waitMs).
   */
  take(
    waitMs = 15_000,
    signal?: AbortSignal,
    instanceId?: string
  ): Promise<RelayDispatchPayload | null> {
    if (this.closed) {
      return Promise.resolve(null);
    }
    this.assertInstanceMatches(instanceId);
    if (signal?.aborted) {
      return Promise.resolve(null);
    }

    const wasRemoteOnline = this.isRemoteOnline();
    this.lastAgentTakeAt = this.now();
    if (!wasRemoteOnline && this.isRemoteOnline()) {
      this.notifyRemoteChannelOnline('take');
    }
    if (!wasRemoteOnline || this.localCancelMap.size > 0) {
      this.notifyRouteInvalidation('远端个人 Agent 已上线，本机执行已取消');
    }
    const effectiveInstanceId = instanceId?.trim() || null;

    while (this.queue.length > 0) {
      if (!this.canInstanceDeliver(effectiveInstanceId)) {
        throw new DomainError(409, 'instance_mismatch', 'Relay instance ID is not active under current protocol');
      }
      const task = this.queue.shift()!;
      if (!this.validateTaskBeforeDelivery(task)) continue;
      if (signal?.aborted) {
        this.queue.unshift(task);
        return Promise.resolve(null);
      }
      task.state = 'delivered';
      task.deliveredToInstanceId = effectiveInstanceId;
      task.lastActivityAt = this.now();
      this.lastAgentTakeAt = this.now();
      this.armHeartbeatWatchdog(task);
      return Promise.resolve(task.payload);
    }

    if (waitMs <= 0) {
      return Promise.resolve(null);
    }

    return new Promise<RelayDispatchPayload | null>((resolve) => {
      const waiter: PendingWaiter = {
        instanceId: effectiveInstanceId,
        signal,
        aborted: false,
        resolve,
        timer: setTimeout(() => {
          this.removeWaiter(waiter);
          resolve(null);
        }, waitMs),
      };
      if (signal) {
        const onAbort = () => {
          waiter.aborted = true;
          this.removeWaiter(waiter);
          resolve(null);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.removeAbortListener = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }
      this.waiters.push(waiter);
    });
  }

  /**
   * Channel reports live progress / lease renewal. Returns cancel=true when the job was stopped by the user.
   */
  heartbeat(input: RelayHeartbeatInput): RelayHeartbeatResult {
    const now = this.now();
    // Allow a revoked/downgraded instance to observe the cancel tombstone for its own cancelled task
    // before rejecting stale instance IDs on active or pending tasks.
    const preTask = this.tasks.get(input.id);
    if (!preTask) {
      const cancelled = this.cancelledTasks.get(input.id);
      if (cancelled) {
        if (cancelled.session !== input.session) {
          throw new DomainError(409, 'version_conflict', 'Relay task session mismatch');
        }
        if (cancelled.expiresAt <= now) {
          this.cancelledTasks.delete(input.id);
          throw new DomainError(404, 'not_found', 'Relay task not found');
        }
        if (cancelled.instanceId && input.instanceId !== cancelled.instanceId) {
          throw new DomainError(409, 'instance_mismatch', 'Relay task instance mismatch');
        }
        return { ok: true, cancel: true };
      }
    }
    this.assertInstanceMatches(input.instanceId);
    const task = preTask;
    if (task) {
      if (task.payload.session !== input.session) {
        throw new DomainError(409, 'version_conflict', 'Relay task session mismatch');
      }
      if (task.deliveredToInstanceId && input.instanceId !== task.deliveredToInstanceId) {
        throw new DomainError(409, 'instance_mismatch', 'Relay task instance mismatch');
      }
      if (task.expectedInstanceId && task.instanceRevision !== this.instanceRevision) {
        this.finish(task, {
          state: 'cancelled',
          error: new DomainError(503, 'relay_offline', '个人 Agent 实例已变更，任务已取消'),
        });
        return { ok: true, cancel: true };
      }
      if (task.enhanced && task.capabilityRevision !== this.capabilityRevision) {
        this.finish(task, {
          state: 'cancelled',
          error: new DomainError(503, 'relay_offline', '个人 Agent 能力已变更，任务已取消'),
        });
        return { ok: true, cancel: true };
      }
      if (task.state !== 'delivered') {
        throw new DomainError(409, 'version_conflict', 'Relay task is not in delivered state');
      }
      if (now >= task.deadlineAt) {
        this.finish(task, {
          state: 'expired',
          error: new DomainError(504, 'internal_error', 'AI relay channel timed out'),
          graceOnDelivered: true,
        });
        return { ok: true, cancel: true };
      }
      const wasRemoteOnline = this.isRemoteOnline();
      task.lastActivityAt = now;
      this.lastAgentTakeAt = now;
      this.armHeartbeatWatchdog(task);
      if (!wasRemoteOnline && this.isRemoteOnline()) {
        this.notifyRemoteChannelOnline('heartbeat');
      }
      const stage = normalizeRelayStage(input.stage);
      const detail = (
        sanitizeHint(typeof input.detail === 'string' ? input.detail : '') ?? ''
      ).slice(0, 500);
      const elapsedMs =
        typeof input.elapsedMs === 'number' && Number.isFinite(input.elapsedMs)
          ? Math.max(0, Math.floor(input.elapsedMs))
          : Math.max(0, now - task.createdAt);
      if (typeof task.onProgress === 'function') {
        try {
          task.onProgress({
            stage,
            detail,
            ...(typeof input.round === 'number' && Number.isFinite(input.round)
              ? { round: Math.max(1, Math.floor(input.round)) }
              : {}),
            elapsedMs,
          });
        } catch {
          // progress observers must not fail heartbeats
        }
      }
      return { ok: true, cancel: false };
    }
    const cancelled = this.cancelledTasks.get(input.id);
    if (cancelled) {
      if (cancelled.session !== input.session) {
        throw new DomainError(409, 'version_conflict', 'Relay task session mismatch');
      }
      if (cancelled.expiresAt <= now) {
        this.cancelledTasks.delete(input.id);
        throw new DomainError(404, 'not_found', 'Relay task not found');
      }
      return { ok: true, cancel: true };
    }
    throw new DomainError(404, 'not_found', 'Relay task not found');
  }

  /**
   * Explicit user cancellation: aborts the waiting promise and tells the next /heartbeat to stop generating.
   */
  cancelTask(id: string): boolean {
    const localCtrl = this.localCancelMap.get(id);
    if (localCtrl) {
      this.localCancelMap.delete(id);
      localCtrl.abort();
      return true;
    }
    const task = this.tasks.get(id);
    if (!task) return false;
    return this.finish(task, {
      state: 'cancelled',
      error: new DomainError(409, 'cancelled', '已手动停止'),
    });
  }

  /**
   * Worker submits completion text, structured reply, or non-blank error to /reply.
   * Validates payload BEFORE removing the task from active tracking.
   */
  reply(input: RelayReplyInput): { ok: true } {
    const hasText = input.text !== undefined;
    const hasStructured = input.structured !== undefined;
    const hasError = input.error !== undefined;

    if (hasError && (hasText || hasStructured)) {
      throw new DomainError(400, 'validation_error', 'Cannot provide both error and reply content');
    }
    if (hasText && hasStructured) {
      throw new DomainError(400, 'validation_error', 'Cannot provide both text and structured reply');
    }
    if (hasError) {
      if (typeof input.error !== 'string' || !input.error.trim()) {
        throw new DomainError(400, 'validation_error', 'Error message must not be blank');
      }
    } else if (hasStructured) {
      if (
        !input.structured ||
        typeof input.structured !== 'object' ||
        typeof input.structured.reply !== 'string'
      ) {
        throw new DomainError(400, 'validation_error', 'Invalid structured reply payload');
      }
    } else if (!hasText || typeof input.text !== 'string') {
      throw new DomainError(400, 'validation_error', 'Either text, structured, or error must be provided');
    }

    this.assertInstanceMatches(input.instanceId);
    const task = this.tasks.get(input.id);
    if (!task) {
      const cancelled = this.cancelledTasks.get(input.id);
      if (cancelled) {
        throw new DomainError(409, 'cancelled', 'Relay task was cancelled');
      }
      throw new DomainError(404, 'not_found', 'Relay task not found');
    }
    if (task.payload.session !== input.session) {
      throw new DomainError(409, 'version_conflict', 'Relay task session mismatch');
    }
    if (task.deliveredToInstanceId && input.instanceId !== task.deliveredToInstanceId) {
      throw new DomainError(409, 'instance_mismatch', 'Relay task instance mismatch');
    }
    if (task.expectedInstanceId && task.instanceRevision !== this.instanceRevision) {
      this.finish(task, {
        state: 'cancelled',
        error: new DomainError(503, 'relay_offline', '个人 Agent 实例已变更，旧回复已拒绝'),
      });
      throw new DomainError(409, 'version_conflict', 'Relay task instance revision expired');
    }
    if (task.enhanced && task.capabilityRevision !== this.capabilityRevision) {
      this.finish(task, {
        state: 'cancelled',
        error: new DomainError(503, 'relay_offline', '个人 Agent 能力已变更，旧回复已拒绝'),
      });
      throw new DomainError(409, 'version_conflict', 'Relay task capability revision expired');
    }
    if (task.state !== 'delivered') {
      throw new DomainError(409, 'version_conflict', 'Relay task is not in delivered state');
    }
    if (this.now() >= task.deadlineAt) {
      this.finish(task, {
        state: 'expired',
        error: new DomainError(504, 'internal_error', 'AI relay channel timed out'),
        graceOnDelivered: true,
      });
      throw new DomainError(409, 'version_conflict', 'Relay task expired');
    }
    if (hasStructured && task.payload.responseFormat !== 'structured') {
      throw new DomainError(400, 'validation_error', 'Structured reply is only allowed for negotiated structured tasks');
    }
    if (task.authorize) {
      const auth = task.authorize({ model: task.payload.wbModel, stage: 'accept' });
      if (
        !auth.ok ||
        (task.payload.wbHostMemory && auth.allowHostMemory === false) ||
        (task.payload.wbHostDocs && auth.allowHostDocs === false)
      ) {
        this.finish(task, {
          state: 'cancelled',
          error: auth.error ?? new DomainError(403, 'forbidden', '账号状态或授权已变更，旧结果已丢弃'),
        });
        throw new DomainError(409, 'version_conflict', 'Relay task authorization expired');
      }
    }

    this.lastAgentTakeAt = this.now();
    this.lastGraceUntil = Math.max(this.lastGraceUntil, this.now() + TASK_EXPIRY_GRACE_MS);

    if (hasError) {
      const cleanError = sanitizeUpstreamErrorText(input.error!) || '上游模型调用失败';
      this.finish(task, {
        state: 'done',
        error: new DomainError(502, 'upstream_error', `上游模型调用失败：${cleanError}`),
      });
      return { ok: true };
    }

    if (hasStructured) {
      const suggestions = Array.isArray(input.structured!.suggestions)
        ? input.structured!.suggestions
        : [];
      this.finish(task, {
        state: 'done',
        result: {
          kind: 'structured',
          reply: input.structured!.reply,
          suggestions: suggestions as AiStructuredSuggestionDto[],
        },
      });
      return { ok: true };
    }

    this.finish(task, {
      state: 'done',
      result: { kind: 'text', text: input.text! },
    });
    return { ok: true };
  }

  /**
   * Clean up timers, abort in-flight tasks, and drain any pending local executions.
   */
  close(): Promise<void> {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      this.removeWaiter(waiter);
      waiter.resolve(null);
    }
    for (const ctrl of this.localCancelMap.values()) {
      ctrl.abort();
    }
    this.localCancelMap.clear();
    for (const task of [...this.tasks.values()]) {
      this.finish(task, {
        state: 'cancelled',
        error: new DomainError(503, 'internal_error', 'Relay bridge closed'),
      });
    }
    this.tasks.clear();
    this.cancelledTasks.clear();
    this.queue.length = 0;
    this.localFallback?.cancelAll?.();
    const localExecWait = this.localPendingExecutions.size > 0
      ? Promise.race([
          Promise.allSettled([...this.localPendingExecutions]).then(() => ({ drained: true as const })),
          new Promise<{ drained: false }>((resolve) => {
            const t = setTimeout(() => resolve({ drained: false }), 5_000);
            unrefTimer(t);
          }),
        ])
      : Promise.resolve({ drained: true as const });
    if (this.localFallback?.drain) {
      return Promise.all([localExecWait, this.localFallback.drain(5_000)]).then(([execRes, res]) => {
        if (!execRes.drained || !res.drained) {
          throw new DomainError(503, 'drain_incomplete', `Local executions did not drain (${res.pending + this.localPendingExecutions.size} pending)`);
        }
        if (res.errors && res.errors.length > 0) {
          throw new DomainError(503, 'drain_incomplete', `Local process cleanup errors: ${res.errors.join('; ')}`);
        }
      });
    }
    return localExecWait.then((execRes) => {
      if (!execRes.drained) {
        throw new DomainError(503, 'drain_incomplete', `Local executions did not drain (${this.localPendingExecutions.size} pending)`);
      }
    });
  }
}
