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
