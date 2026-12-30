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
};

export type AssistantConnectionStatusKind = 'online' | 'unverified' | 'offline' | 'disabled';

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
}

export interface AiChannelGuard {
  captureSession(account: AiChannelAccount): AiChannelSession;
  beginRequest(account: AiChannelAccount): AiChannelRequestTicket;
  isSessionCurrent(account: AiChannelAccount, session: AiChannelSession): boolean;
  isRequestCurrent(account: AiChannelAccount, ticket: AiChannelRequestTicket): boolean;
  bumpConfigVersion(): void;
  resetAccount(): void;
}

export function createAiChannelGuard(): AiChannelGuard {
  let configVersion = 0;
  let requestOrder = 0;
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
    bumpConfigVersion() {
      configVersion += 1;
    },
    resetAccount() {
      configVersion += 1;
      requestOrder += 1;
    },
  };
}

export type LocalAgentTestRefreshResult = 'ok' | 'failed' | 'stale';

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
  if (!input.sessionCurrent) return { kind: 'discard' };
  if (!input.testOk) {
    return {
      kind: 'result',
      ok: false,
      text: input.testError || '连接失败，请稍后重试',
    };
  }
  if (input.refreshResult === 'stale') return { kind: 'discard' };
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
  if (!input.sessionCurrent) return { kind: 'discard' };
  if (!input.testOk) {
    return {
      kind: 'feedback',
      tone: 'error',
      text: input.testError || '本机助手验证失败，请检查配置后重试。',
    };
  }
  if (input.refreshOutcome === 'stale') return { kind: 'discard' };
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
  refreshOutcome: AiStatusRefreshOutcome;
  refreshError?: string;
  channel: Pick<AssistantChannelSnapshot, 'online' | 'localBridgeAllowed'>;
}): AssistantCardActionResolution {
  if (input.refreshOutcome === 'stale') return { kind: 'discard' };
  if (input.refreshOutcome === 'failed') {
    return {
      kind: 'feedback',
      tone: 'error',
      text: input.refreshError || '检测连接失败，请稍后重试。',
    };
  }
  if (input.channel.online) return { kind: 'clear' };
  return {
    kind: 'feedback',
    tone: 'error',
    text: input.channel.localBridgeAllowed
      ? '仍未检测到在线通道，请确认本机助手已配置并通过测试后重试。'
      : '仍未检测到云端助手在线，请确认服务端助手通道（agent-worker）已启动后重试。',
  };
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

export function resolveSseConnectEffects(isReconnect: boolean): {
  refreshAiChannel: boolean;
  notifyJobRecovery: boolean;
} {
  return { refreshAiChannel: isReconnect, notifyJobRecovery: isReconnect };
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

  if (channel.online) {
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
