import type { AiChannelDeploymentMode, AiChannelSource } from '@workbench/shared';

export interface AssistantChannelSnapshot {
  source: AiChannelSource;
  configured: boolean;
  online: boolean;
  localVerified: boolean;
  deploymentMode: AiChannelDeploymentMode;
  localBridgeAllowed: boolean;
  localCliAllowed: boolean;
  agentDisplayName: string;
  unconfirmed: boolean;
}

export const DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT: AssistantChannelSnapshot = {
  source: 'none',
  configured: false,
  online: false,
  localVerified: false,
  deploymentMode: 'cloud-relay',
  localBridgeAllowed: false,
  localCliAllowed: false,
  agentDisplayName: '个人 Agent',
  unconfirmed: false,
};

export type AssistantConnectionStatusKind =
  | 'online'
  | 'unverified'
  | 'pending'
  | 'offline'
  | 'disabled';

export type AssistantCardActionKind =
  | 'verify_local'
  | 'goto_local_agent'
  | 'goto_external_agent'
  | 'recheck';

export interface AssistantLayerStatus {
  label: string;
  value: string;
  tone: 'ok' | 'pending' | 'muted';
}

export interface AssistantCardAction {
  kind: AssistantCardActionKind;
  label: string;
}

export interface AssistantOfflineCardModel {
  title: string;
  desc: string;
  layers: AssistantLayerStatus[];
  primaryAction: AssistantCardAction | null;
  secondaryAction: AssistantCardAction | null;
  note: string | null;
}

export interface AssistantConnectionPresentation {
  statusKind: AssistantConnectionStatusKind;
  headerStatusText: string;
  dotClass: '' | 'is-online' | 'is-pending';
  card: AssistantOfflineCardModel | null;
}

export interface AssistantChannelSnapshotPatch {
  source?: AiChannelSource;
  configured?: boolean;
  online?: boolean;
  localVerified?: boolean;
  deploymentMode?: AiChannelDeploymentMode;
  localBridgeAllowed?: boolean;
  localCliAllowed?: boolean;
  agentDisplayName?: string;
  unconfirmed?: boolean;
}

export function mergeAssistantChannelSnapshot(
  prev: AssistantChannelSnapshot,
  patch: AssistantChannelSnapshotPatch
): AssistantChannelSnapshot {
  return {
    source: patch.source ?? prev.source,
    configured: patch.configured !== undefined ? Boolean(patch.configured) : prev.configured,
    online: patch.online !== undefined ? Boolean(patch.online) : prev.online,
    localVerified:
      patch.localVerified !== undefined ? Boolean(patch.localVerified) : prev.localVerified,
    deploymentMode: patch.deploymentMode ?? prev.deploymentMode,
    localBridgeAllowed:
      patch.localBridgeAllowed !== undefined
        ? Boolean(patch.localBridgeAllowed)
        : prev.localBridgeAllowed,
    localCliAllowed:
      patch.localCliAllowed !== undefined ? Boolean(patch.localCliAllowed) : prev.localCliAllowed,
    agentDisplayName: patch.agentDisplayName || prev.agentDisplayName || '个人 Agent',
    unconfirmed:
      patch.unconfirmed !== undefined
        ? Boolean(patch.unconfirmed)
        : patch.online !== undefined
          ? false
          : Boolean(prev.unconfirmed),
  };
}

export function isTrustedAiChannelOnline(
  channel: Pick<AssistantChannelSnapshot, 'online' | 'unconfirmed'>
): boolean {
  return Boolean(channel.online) && !channel.unconfirmed;
}

export type AiChannelReceiptKind =
  | 'local-test'
  | 'local-verify'
  | 'chat-failure'
  | 'submit-error'
  | 'recheck'
  | 'channel-failure';

export interface AiChannelReceipt {
  kind: AiChannelReceiptKind;
  ok: boolean;
  text: string;
  generation: number;
  userId: string | null;
  configVersion: number;
  requestOrder: number;
}

export type AiChannelReceiptInput = Pick<AiChannelReceipt, 'kind' | 'ok' | 'text'>;

export interface AiConnectionView {
  channel: AssistantChannelSnapshot;
  online: boolean;
  unconfirmed: boolean;
  receipt: AiChannelReceipt | null;
}

export function resolveAiConnectionView(
  channel: AssistantChannelSnapshot,
  receipt: AiChannelReceipt | null,
  session: AiChannelSession
): AiConnectionView {
  const receiptCurrent =
    receipt !== null &&
    receipt.generation === session.generation &&
    (receipt.userId ?? null) === (session.userId ?? null) &&
    receipt.configVersion === session.configVersion;
  return {
    channel,
    online: isTrustedAiChannelOnline(channel),
    unconfirmed: Boolean(channel.unconfirmed),
    receipt: receiptCurrent ? receipt : null,
  };
}

export type AiChannelReadbackAffected = 'active' | 'local' | 'remote';

export interface AiChannelReadbackOptions {
  affectedSource?: AiChannelReadbackAffected;
  markUnconfirmedOnFailure?: boolean;
  rethrow?: boolean;
  expectedSession?: AiChannelSession;
  background?: boolean;
}

export function resolveAffectedChannelSource(
  channel: Pick<AssistantChannelSnapshot, 'source' | 'localBridgeAllowed'>,
  affected: AiChannelReadbackAffected = 'active'
): 'local' | 'remote' {
  if (affected === 'local' || affected === 'remote') return affected;
  if (channel.source === 'local') return 'local';
  if (channel.source === 'remote') return 'remote';
  return channel.localBridgeAllowed ? 'local' : 'remote';
}

export function resolveReadbackFailureSnapshot(
  prev: AssistantChannelSnapshot,
  affected: AiChannelReadbackAffected = 'active'
): AssistantChannelSnapshot {
  const target = resolveAffectedChannelSource(prev, affected);
  if (target === 'local' && prev.source === 'remote' && isTrustedAiChannelOnline(prev)) {
    return prev;
  }
  if (target === 'remote' && prev.source === 'local' && isTrustedAiChannelOnline(prev)) {
    return prev;
  }
  return {
    ...prev,
    online: false,
    localVerified: target === 'local' ? false : prev.localVerified,
    unconfirmed: true,
  };
}

export interface AiChannelAccount {
  generation: number;
  userId: string | null;
}

export interface AiChannelSession extends AiChannelAccount {
  configVersion: number;
}

export interface AiChannelRequestTicket extends AiChannelSession {
  requestOrder: number;
}

export type AiStatusRefreshOutcome = 'applied' | 'stale' | 'failed';

export interface AiStatusRefreshResult {
  outcome: AiStatusRefreshOutcome;
  channel: AssistantChannelSnapshot;
  error?: unknown;
  ticket?: AiChannelRequestTicket;
}

export interface AiChannelGuard {
  captureSession(account: AiChannelAccount): AiChannelSession;
  beginRequest(account: AiChannelAccount): AiChannelRequestTicket;
  isSessionCurrent(account: AiChannelAccount, session: AiChannelSession): boolean;
  isRequestCurrent(account: AiChannelAccount, ticket: AiChannelRequestTicket): boolean;
  currentRequestOrder(): number;
  getInFlightReadback(backgroundOnly?: boolean): Promise<AiStatusRefreshResult> | null;
  trackInFlightReadback(promise: Promise<AiStatusRefreshResult>, background?: boolean): void;
  clearInFlightReadback(promise: Promise<AiStatusRefreshResult>): void;
  bumpConfigVersion(): void;
  resetAccount(): void;
}

export function createAiChannelGuard(): AiChannelGuard {
  let configVersion = 0;
  let requestOrder = 0;
  let inFlightReadback: { promise: Promise<AiStatusRefreshResult>; background: boolean } | null = null;
  const sameAccount = (a: AiChannelAccount, b: AiChannelAccount): boolean =>
    a.generation === b.generation && (a.userId ?? null) === (b.userId ?? null);

  return {
    captureSession(account) {
      return { generation: account.generation, userId: account.userId, configVersion };
    },
    beginRequest(account) {
      requestOrder += 1;
      return {
        generation: account.generation,
        userId: account.userId,
        configVersion,
        requestOrder,
      };
    },
    isSessionCurrent(account, session) {
      return sameAccount(account, session) && session.configVersion === configVersion;
    },
    isRequestCurrent(account, ticket) {
      return (
        sameAccount(account, ticket) &&
        ticket.configVersion === configVersion &&
        ticket.requestOrder === requestOrder
      );
    },
    currentRequestOrder() {
      return requestOrder;
    },
    getInFlightReadback(backgroundOnly = false) {
      return !inFlightReadback || (backgroundOnly && !inFlightReadback.background) ? null : inFlightReadback.promise;
    },
    trackInFlightReadback(promise, background = false) { inFlightReadback = { promise, background }; },
    clearInFlightReadback(promise) { if (inFlightReadback?.promise === promise) inFlightReadback = null; },
    bumpConfigVersion() {
      configVersion += 1;
      inFlightReadback = null;
    },
    resetAccount() {
      configVersion += 1;
      requestOrder += 1;
      inFlightReadback = null;
    },
  };
}

export type LocalAgentTestRefreshResult = AiStatusRefreshOutcome;

export type LocalAgentTestResolution =
  | { kind: 'discard' }
  | { kind: 'result'; ok: boolean; text: string };

export function resolveLocalAgentTestResolution(input: {
  sessionCurrent: boolean;
  testOk: boolean;
  testError?: string;
  refreshResult: LocalAgentTestRefreshResult;
  channel: Pick<AssistantChannelSnapshot, 'online' | 'localVerified'>;
  latencyMs?: number;
}): LocalAgentTestResolution {
  if (!input.sessionCurrent || input.refreshResult === 'stale') return { kind: 'discard' };
  if (!input.testOk) {
    const base = input.testError || '连接失败，请稍后重试';
    return {
      kind: 'result',
      ok: false,
      text:
        input.refreshResult === 'failed' ? `${base}（连接状态待确认，请重检）` : base,
    };
  }
  if (input.refreshResult === 'failed') {
    return {
      kind: 'result',
      ok: false,
      text: '测试已返回，但读取当前连接状态失败，请重试',
    };
  }
  if (!input.channel.online || !input.channel.localVerified) {
    return {
      kind: 'result',
      ok: false,
      text: '测试已返回，但当前通道未在线或尚未通过验证，请重试',
    };
  }
  const ms =
    typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs)
      ? Math.max(0, Math.round(input.latencyMs))
      : 0;
  return { kind: 'result', ok: true, text: `连接成功 · ${ms} ms` };
}

export type AssistantCardActionResolution =
  | { kind: 'discard' }
  | { kind: 'toast'; message: string }
  | { kind: 'feedback'; tone: 'ok' | 'error'; text: string }
  | { kind: 'clear' };

export function resolveAssistantLocalVerifyResolution(input: {
  sessionCurrent: boolean;
  testOk: boolean;
  testError?: string;
  refreshOutcome: AiStatusRefreshOutcome;
  refreshError?: string;
  channel: Pick<AssistantChannelSnapshot, 'online' | 'localVerified'>;
}): AssistantCardActionResolution {
  if (!input.sessionCurrent || input.refreshOutcome === 'stale') return { kind: 'discard' };
  if (!input.testOk) {
    const base = input.testError || '本机助手验证失败，请检查配置后重试。';
    return {
      kind: 'feedback',
      tone: 'error',
      text:
        input.refreshOutcome === 'failed' ? `${base}（连接状态待确认，请重检）` : base,
    };
  }
  if (input.refreshOutcome === 'failed') {
    return {
      kind: 'feedback',
      tone: 'error',
      text: input.refreshError || '读取当前连接状态失败，请稍后重试。',
    };
  }
  if (input.channel.online && input.channel.localVerified) {
    return { kind: 'toast', message: '本机助手已验证并连通' };
  }
  return {
    kind: 'feedback',
    tone: 'error',
    text: '验证已返回，但当前通道仍未在线或未通过验证，请重试。',
  };
}

export function resolveAssistantRecheckResolution(input: {
  sessionCurrent?: boolean;
  refreshOutcome: AiStatusRefreshOutcome;
  refreshError?: string;
  channel: Pick<AssistantChannelSnapshot, 'online' | 'localBridgeAllowed'> & {
    unconfirmed?: boolean;
  };
}): AssistantCardActionResolution {
  if (input.sessionCurrent === false || input.refreshOutcome === 'stale') return { kind: 'discard' };
  if (input.refreshOutcome === 'failed') {
    return {
      kind: 'feedback',
      tone: 'error',
      text: input.refreshError || '检测连接失败，当前状态待确认，请稍后重试。',
    };
  }
  if (input.channel.online && !input.channel.unconfirmed) return { kind: 'clear' };
  return {
    kind: 'feedback',
    tone: 'error',
    text: input.channel.localBridgeAllowed
      ? '仍未检测到在线通道，请确认本机助手已配置并通过测试后重试。'
      : '仍未检测到云端助手在线，请确认服务端助手通道（agent-worker）已启动后重试。',
  };
}

export function resolveChannelFailureReadbackResolution(input: {
  sessionCurrent: boolean;
  refreshOutcome: AiStatusRefreshOutcome;
  channel: AssistantChannelSnapshot;
  failureText: string;
}): AssistantCardActionResolution {
  if (!input.sessionCurrent || input.refreshOutcome === 'stale') return { kind: 'discard' };
  if (input.refreshOutcome === 'failed') {
    return {
      kind: 'feedback',
      tone: 'error',
      text: `${input.failureText}（连接状态待确认，请重检）`,
    };
  }
  if (!isTrustedAiChannelOnline(input.channel)) {
    return { kind: 'feedback', tone: 'error', text: input.failureText };
  }
  return { kind: 'clear' };
}

export function resolveAssistantHistoryRecheckAction(input: {
  chatEnabled: boolean;
  channelOnline: boolean;
  hasChatMessages: boolean;
  connection: AssistantConnectionPresentation;
}): AssistantCardAction | null {
  if (!input.chatEnabled || input.channelOnline || !input.hasChatMessages || !input.connection.card) {
    return null;
  }
  const { primaryAction, secondaryAction } = input.connection.card;
  if (primaryAction?.kind === 'recheck') return primaryAction;
  if (secondaryAction?.kind === 'recheck') return secondaryAction;
  if (primaryAction?.kind === 'verify_local') return primaryAction;
  return null;
}

export const ASSISTANT_CHANNEL_POLL_INTERVAL_MS = 20_000;

export function shouldPollAssistantChannel(
  channel: Pick<AssistantChannelSnapshot, 'online' | 'unconfirmed'>,
  options: { hidden?: boolean } = {}
): boolean {
  if (options.hidden) return false;
  return !isTrustedAiChannelOnline(channel);
}

export function isAiChannelStatusEvent(input: { type?: unknown; online?: unknown }): boolean {
  return input.type === 'ai.channel_status' && input.online !== false;
}

export function resolveSseConnectEffects(isReconnect: boolean): {
  refreshAiChannel: boolean;
  notifyJobRecovery: boolean;
} {
  // First connect and reconnects both read back the authoritative channel state; job recovery
  // remains reconnect-only so cold start does not duplicate active-job discovery.
  return { refreshAiChannel: true, notifyJobRecovery: isReconnect };
}

export const ASSISTANT_TEST_QUESTION = '今天有哪些重点任务或待跟进事项？';

export function resolveAssistantConnectionPresentation(input: {
  chatEnabled: boolean;
  channel: AssistantChannelSnapshot;
  hasExternalTokens: boolean;
}): AssistantConnectionPresentation {
  const { chatEnabled, channel, hasExternalTokens } = input;

  if (!chatEnabled) {
    return {
      statusKind: 'disabled',
      headerStatusText: '已关闭',
      dotClass: '',
      card: null,
    };
  }

  if (isTrustedAiChannelOnline(channel)) {
    return {
      statusKind: 'online',
      headerStatusText: '已连接',
      dotClass: 'is-online',
      card: null,
    };
  }

  const externalLayer: AssistantLayerStatus = hasExternalTokens
    ? { label: 'Skill / CLI 通道', value: '已启用密钥', tone: 'ok' }
    : { label: 'Skill / CLI 通道', value: '未配置', tone: 'muted' };

  const externalSeparationNote = hasExternalTokens
    ? '外部 Skill / CLI 仅用于主动读取和提交建议，不代表右侧实时对话已连通。'
    : null;

  if (channel.unconfirmed) {
    return {
      statusKind: 'pending',
      headerStatusText: '待确认',
      dotClass: 'is-pending',
      card: {
        title: '连接状态待确认',
        desc: '最近一次通道异常或状态回读未能确认当前状态，请重新检测对话通道。',
        layers: [
          { label: '机主账号', value: '已就绪', tone: 'ok' },
          externalLayer,
          { label: '右侧对话通道', value: '待确认', tone: 'pending' },
        ],
        primaryAction: { kind: 'recheck', label: '重新检测' },
        secondaryAction: channel.localBridgeAllowed
          ? { kind: 'goto_local_agent', label: '检查本机配置' }
          : { kind: 'goto_external_agent', label: '外部助手与密钥设置' },
        note: externalSeparationNote,
      },
    };
  }

  if (channel.configured && channel.source === 'local' && channel.localBridgeAllowed) {
    return {
      statusKind: 'unverified',
      headerStatusText: '待验证',
      dotClass: 'is-pending',
      card: {
        title: '本机助手待重新验证',
        desc: '本机连接配置已保留，验证通过后即可恢复右侧实时对话。',
        layers: [
          { label: '机主账号', value: '已就绪', tone: 'ok' },
          externalLayer,
          { label: '右侧对话通道', value: '待验证', tone: 'pending' },
        ],
        primaryAction: { kind: 'verify_local', label: '验证并连接' },
        secondaryAction: { kind: 'goto_local_agent', label: '检查本机配置' },
        note: externalSeparationNote,
      },
    };
  }

  if (channel.localBridgeAllowed) {
    return {
      statusKind: 'offline',
      headerStatusText: '未连接',
      dotClass: '',
      card: {
        title: '接入你的个人 Agent',
        desc:
          channel.deploymentMode === 'cloud-fixed'
            ? '机主账号已就绪。验证当前部署的固定助手网关后，即可在右侧直接问答。'
            : '机主账号已就绪。在设置页接好本机助手或兼容网关并测试通过后，即可在右侧直接问答。',
        layers: [
          { label: '机主账号', value: '已就绪', tone: 'ok' },
          externalLayer,
          { label: '右侧对话通道', value: '未连接', tone: 'muted' },
        ],
        primaryAction: { kind: 'goto_local_agent', label: '前往配置本机 Agent' },
        secondaryAction: { kind: 'recheck', label: '重新检测' },
        note:
          externalSeparationNote ??
          (channel.localCliAllowed
            ? '若使用本机 CLI，需由你本人在设置页通过系统选择器批准程序后测试连接。'
            : null),
      },
    };
  }

  // Cloud / Cloud-thin without local bridge (remote Relay worker mode)
  return {
    statusKind: 'offline',
    headerStatusText: '未连接',
    dotClass: '',
    card: {
      title: '云端对话通道尚未连接',
      desc: '当前部署由云端助手通道提供右侧对话。请在服务端启动助手服务（agent-worker）或接入兼容 Relay 助手后重新检测。',
      layers: [
        { label: '机主账号', value: '已就绪', tone: 'ok' },
        externalLayer,
        { label: '右侧对话通道', value: '未连接', tone: 'muted' },
      ],
      primaryAction: { kind: 'recheck', label: '重新检测连接' },
      secondaryAction: { kind: 'goto_external_agent', label: '外部助手与密钥设置' },
      note:
        externalSeparationNote ??
        '如需让外部 Skill / CLI（如 OpenCode、WorkBuddy）读取或提交待确认建议，可在设置页由机主生成访问密钥。',
    },
  };
}
