/**
 * Shared network DTO types for unified AI channel lifecycle, capabilities,
 * protocol 1.0/1.1 negotiation, and structured replies.
 *
 * Inbound Zod parsing and authorization decisions live in apps/api.
 */

export type AiChannelProtocolVersion = '1.0' | '1.1';

export type AiChannelSource = 'remote' | 'local' | 'none';

export type AiChannelCapabilityKey = 'memory' | 'hostDocs';

export type AiChannelFeatureReason =
  | 'ok'
  | 'not_configured'
  | 'offline'
  | 'not_owner'
  | 'protocol_unsupported'
  | 'agent_unsupported'
  | 'policy_disabled'
  | 'limit_disabled'
  | 'restricted_token';

export interface AiChannelFeatureState {
  supported: boolean;
  eligible: boolean;
  enabled: boolean;
  effective: boolean;
  reason: AiChannelFeatureReason;
}

export interface AiChannelFeatures {
  memory: AiChannelFeatureState;
  hostDocs: AiChannelFeatureState;
}

export interface AiChannelCapabilities {
  memory?: boolean;
  hostDocs?: boolean;
  structuredOutput?: boolean;
}

export interface AiChannelModelDescriptor {
  id: string;
  label?: string;
  group?: string;
  provider?: string;
}

export interface AiChannelConnectedAgent {
  name?: string;
  agentDisplayName?: string;
  driver?: string;
  version?: string;
  host?: string;
  protocolVersion?: AiChannelProtocolVersion;
  instanceId?: string;
  capabilities?: AiChannelCapabilities;
}

export interface AiChannelCatalogSnapshot {
  defaultModel: string;
  models: AiChannelModelDescriptor[];
  agent: AiChannelConnectedAgent | null;
  protocolVersion: AiChannelProtocolVersion;
  instanceId?: string | null;
  updatedAt: string | null;
}

export interface AiChannelResolvedView {
  source: AiChannelSource;
  configured: boolean;
  online: boolean;
  protocolVersion: AiChannelProtocolVersion;
  catalog: AiChannelCatalogSnapshot;
  connectedAgent: AiChannelConnectedAgent | null;
  agentDisplayName: string;
  features: AiChannelFeatures;
  localVerified?: boolean;
  localConfigFingerprint?: string | null;
}

export interface AiStructuredSuggestionDto {
  action: string;
  payload: Record<string, unknown>;
  summaryZh?: string;
  risk?: 'low' | 'medium' | 'high';
}

export interface AiStructuredReplyDto {
  reply: string;
  suggestions?: AiStructuredSuggestionDto[];
}

export interface AiSuggestionParseNoticeDto {
  skippedCount: number;
  message: string;
}

export type AiChannelTurnResult =
  | { kind: 'text'; text: string }
  | { kind: 'structured'; reply: string; suggestions: AiStructuredSuggestionDto[] };

/**
 * wb-040 事项16 划词来源契约（服务端权威核验，前端片3/4 按此登记来源）。
 * 页面/焦点/父容器/客户端隔离标志均无权替代出处；缺省 source 的纯文本划词一律受保护。
 */
export type QuoteSourceEntityType = 'project' | 'task' | 'event' | 'note';

export interface QuoteSourceDescriptor {
  entityType: QuoteSourceEntityType;
  entityId: string;
  /** 捕获时对象的真实项目归属；无项目对象必须为 null，由服务端核实。 */
  projectId: string | null;
  /** 实选正文所在字段（task: title|note；event: title|note|location；note: content；project: name|client|progress_summary|next_step）。 */
  field: string;
  /** 捕获时对象版本；服务端比对当前版本，变化即失效。 */
  version: number;
}

/** 可见隔离来源的固定提示（同步 200 / 异步 202 完成态唯一允许的回复）。 */
export const ISOLATED_QUOTE_NOTICE = '这是隔离项目，暂不支持对选中的内容提问。';
/** 来源缺失或失效时的中性提示（不冒称隔离、不透露项目存在）。 */
export const QUOTE_SOURCE_UNVERIFIED_NOTICE = '无法确认选文来源，请重新选择。';
/** 来源缺失/失效的错误码（HTTP 422，零落盘、零外发）。 */
export const QUOTE_SOURCE_UNVERIFIED_CODE = 'quote_source_unverified';
