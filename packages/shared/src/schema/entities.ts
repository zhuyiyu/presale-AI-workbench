import { z } from 'zod';

export const SystemRoleSchema = z.enum(['super_admin', 'admin', 'member', 'guest']);
export type SystemRole = z.infer<typeof SystemRoleSchema>;

export const ProjectRoleSchema = z.enum(['owner', 'editor', 'viewer']);
export type ProjectRole = z.infer<typeof ProjectRoleSchema>;

export const TokenScopeSchema = z.enum([
  'full',
  'widget:rw',
  'agent:read',
  'agent:propose',
  'agent:apply',
]);
export type TokenScope = z.infer<typeof TokenScopeSchema>;

export const UserStatusSchema = z.enum(['active', 'disabled']);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const ProjectVisibilitySchema = z.enum(['private', 'shared']);
export type ProjectVisibility = z.infer<typeof ProjectVisibilitySchema>;

export const AiScopePolicySchema = z.enum(['normal', 'isolated']);
export type AiScopePolicy = z.infer<typeof AiScopePolicySchema>;

export const TaskStatusSchema = z.enum(['todo', 'doing', 'waiting', 'done', 'cancelled']);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const PrioritySchema = z.enum(['高', '中', '低']);
export type Priority = z.infer<typeof PrioritySchema>;

export const EventCategorySchema = z.enum(['work', 'meeting', 'deadline', 'personal', 'other']);
export type EventCategory = z.infer<typeof EventCategorySchema>;

export const ActionViaSchema = z.enum(['web', 'widget', 'ai_confirm', 'cli', 'system']);
export type ActionVia = z.infer<typeof ActionViaSchema>;

export const ModuleFlagsSchema = z.object({
  calendar: z.boolean().default(true),
  news: z.boolean().default(true),
  learning: z.boolean().default(true),
  apps: z.boolean().default(true),
});
export type ModuleFlags = z.infer<typeof ModuleFlagsSchema>;

export const NewsAutoTranslateSettingSchema = z.object({
  newsAutoTranslateEn: z.boolean().default(false),
});
export type NewsAutoTranslateSetting = z.infer<typeof NewsAutoTranslateSettingSchema>;

export const AiPolicySchema = z.object({
  chat: z.boolean().default(true),
  directWrite: z.boolean().default(false),
  hostMemory: z.boolean().default(false),
  hostDocs: z.boolean().default(false),
  dailyLimit: z.number().int().min(0).default(100),
  allowedModels: z.array(z.string()).default([]),
});
export type AiPolicy = z.infer<typeof AiPolicySchema>;

/**
 * Admin-managed ceilings stored separately from user self-service preferences.
 * Effective capability is always preference ∩ limit (see mapUserRow).
 */
export const AiLimitsSchema = z.object({
  chat: z.boolean().default(true),
  directWrite: z.boolean().default(true),
  hostMemory: z.boolean().default(false),
  hostDocs: z.boolean().default(false),
});
export type AiLimits = z.infer<typeof AiLimitsSchema>;

export function defaultAiLimitsForRole(role: SystemRole): AiLimits {
  if (role === 'super_admin') {
    return { chat: true, directWrite: true, hostMemory: true, hostDocs: true };
  }
  return { chat: true, directWrite: true, hostMemory: false, hostDocs: false };
}

export const UserSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1).max(64),
  displayName: z.string().default(''),
  role: SystemRoleSchema,
  status: UserStatusSchema.default('active'),
  moduleFlags: ModuleFlagsSchema,
  aiPolicy: AiPolicySchema,
  aiLimits: AiLimitsSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type User = z.infer<typeof UserSchema>;

export const ActorSchema = z.object({
  userId: z.string().min(1),
  username: z.string().min(1),
  displayName: z.string().default(''),
  role: SystemRoleSchema,
  status: UserStatusSchema,
  moduleFlags: ModuleFlagsSchema,
  aiPolicy: AiPolicySchema,
  aiLimits: AiLimitsSchema.optional(),
  authType: z.enum(['session', 'token', 'standalone']),
  /** True only for the standalone desktop handshake or a session bootstrapped by it. */
  desktopAuth: z.boolean().optional(),
  tokenId: z.string().optional(),
  tokenScopes: z.array(TokenScopeSchema).optional(),
  allowDirectWrite: z.boolean().default(false),
  tenantId: z.string().optional(),
  orgUnitIds: z.array(z.string()).optional(),
});
export type Actor = z.infer<typeof ActorSchema>;

export const ActorCapabilitiesSchema = z.object({
  hostMemory: z.boolean(),
  hostDocs: z.boolean(),
  directWrite: z.boolean(),
  manageAccounts: z.boolean(),
  shareProjects: z.boolean(),
  viewAuditLogs: z.boolean(),
});
export type ActorCapabilities = z.infer<typeof ActorCapabilitiesSchema>;

export const ProjectSchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  name: z.string().min(1),
  client: z.string().default(''),
  type: z.string().default('通用项目'),
  stage: z.string().default('进行中'),
  status: z.string().default('active'),
  priority: z.string().default('中'),
  risk: z.string().default('低'),
  visibility: ProjectVisibilitySchema.default('private'),
  aiScopePolicy: AiScopePolicySchema.default('normal'),
  modules: z.array(z.string()).default([]),
  progressSummary: z.string().default(''),
  nextStep: z.string().default(''),
  dueDate: z.string().default(''),
  extra: z.record(z.unknown()).default({}),
  version: z.number().int().min(1).default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const ProjectMemberSchema = z.object({
  projectId: z.string().min(1),
  userId: z.string().min(1),
  role: ProjectRoleSchema,
  addedAt: z.string(),
});
export type ProjectMember = z.infer<typeof ProjectMemberSchema>;

export const WaitContactRoleSchema = z.enum(['client', 'colleague', 'vendor', 'leader', 'other']);
export type WaitContactRole = z.infer<typeof WaitContactRoleSchema>;

export const CaptureSourceSchema = z.enum(['web', 'widget', 'voice', 'cli', 'hotkey']);
export type CaptureSource = z.infer<typeof CaptureSourceSchema>;

export const CaptureStatusSchema = z.enum(['pending', 'triaged', 'archived']);
export type CaptureStatus = z.infer<typeof CaptureStatusSchema>;

export const TaskSchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  projectId: z.string().nullable().default(null),
  title: z.string().min(1),
  module: z.string().default(''),
  status: z.string().default('todo'),
  priority: z.string().default('中'),
  dueDate: z.string().default(''),
  followUpDate: z.string().default(''),
  waitingFor: z.string().default(''),
  waitContact: z.string().default(''),
  waitContactRole: WaitContactRoleSchema.default('other'),
  followUpCount: z.number().int().min(0).default(0),
  lastFollowedUpAt: z.string().default(''),
  estimatedMinutes: z.number().int().min(0).default(0),
  scheduledDate: z.string().default(''),
  scheduledStart: z.string().default(''),
  scheduledEnd: z.string().default(''),
  pinnedTop3Date: z.string().default(''),
  note: z.string().default(''),
  externalRef: z.record(z.unknown()).default({}),
  version: z.number().int().min(1).default(1),
  completedAt: z.string().default(''),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

export const CalendarEventSchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  projectId: z.string().nullable().default(null),
  title: z.string().min(1),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().default(''),
  endTime: z.string().default(''),
  allDay: z.boolean().default(false),
  category: z.string().default('work'),
  location: z.string().default(''),
  meetingUrl: z.string().default(''),
  rrule: z.string().default(''),
  note: z.string().default(''),
  source: z.string().default('manual'),
  externalUid: z.string().default(''),
  readOnly: z.boolean().default(false),
  version: z.number().int().min(1).default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CalendarEvent = z.infer<typeof CalendarEventSchema>;

export const NoteSchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  projectId: z.string().nullable().default(null),
  category: z.string().default('其他'),
  content: z.string(),
  pinned: z.boolean().default(false),
  version: z.number().int().min(1).default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

export const DocumentVersionSchema = z.object({
  ownerId: z.string().min(1),
  projectId: z.string().min(1),
  taskId: z.string().default(''),
  version: z.number().int().min(1),
  markdown: z.string(),
  updatedBy: z.string().min(1),
  createdAt: z.string(),
});
export type DocumentVersion = z.infer<typeof DocumentVersionSchema>;

export const InboxSuggestionSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  projectId: z.string().nullable().default(null),
  actionName: z.string().min(1),
  status: z.enum(['pending', 'confirmed', 'ignored', 'undone']).default('pending'),
  source: z.record(z.unknown()).default({}),
  payload: z.record(z.unknown()).default({}),
  summaryZh: z.string().default(''),
  result: z.record(z.unknown()).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type InboxSuggestion = z.infer<typeof InboxSuggestionSchema>;

export const ChangeBatchEntrySchema = z.object({
  entityType: z.enum(['project', 'task', 'event', 'note', 'document', 'inbox', 'user', 'settings', 'capture']),
  entityId: z.string().min(1),
  op: z.enum(['create', 'update', 'delete']),
  beforeVersion: z.number().int().min(0),
  afterVersion: z.number().int().min(0),
  beforeRow: z.record(z.unknown()).nullable(),
  afterRow: z.record(z.unknown()).nullable(),
});
export type ChangeBatchEntry = z.infer<typeof ChangeBatchEntrySchema>;

// V3.1 Shared Domain Types
export const CaptureItemSchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  content: z.string().min(1),
  source: CaptureSourceSchema.default('web'),
  status: CaptureStatusSchema.default('pending'),
  attachments: z.array(z.record(z.unknown())).default([]),
  aiSuggestionId: z.string().default(''),
  version: z.number().int().min(1).default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CaptureItem = z.infer<typeof CaptureItemSchema>;

export const VoiceSttPublicViewSchema = z.object({
  configured: z.boolean(),
  enabled: z.boolean(),
  baseUrl: z.string(),
  hasApiKey: z.boolean(),
  apiKeyMask: z.string(),
  model: z.string(),
  language: z.string(),
  hotwordCorrection: z.boolean(),
  captureAutoSubmit: z.boolean(),
});
export type VoiceSttPublicView = z.infer<typeof VoiceSttPublicViewSchema>;

export interface ImpactConflictItem {
  kind: 'event' | 'task';
  id: string;
  title: string;
  date: string;
  start: string;
  end: string;
  projectName?: string;
}

export interface ImpactAlternativeSlot {
  date: string;
  start: string;
  end: string;
  durationMinutes: number;
  label: string;
}

export interface ImpactAssessment {
  action: string;
  targetDate: string;
  hasRisks: boolean;
  riskLevel: 'none' | 'low' | 'medium' | 'high';
  timeConflicts: ImpactConflictItem[];
  workloadWarning: {
    overloaded: boolean;
    lunchConflict: boolean;
    scheduledMinutes: number;
    capacityMinutes: number;
    utilizationPct: number;
    message: string;
  } | null;
  priorityPressure: {
    pressured: boolean;
    top3Count: number;
    highPriorityCount: number;
    message: string;
  } | null;
  relatedProjectImpacts: Array<{
    projectId: string;
    projectName: string;
    severity: 'warning' | 'high';
    message: string;
  }>;
  suggestedAlternatives: ImpactAlternativeSlot[];
  summaryZh: string;
}

export interface ProjectBrief {
  projectName: string;
  client: string;
  stage: string;
  status: string;
  risk: string;
  dueDate: string;
  daysUntilDue: number | null;
  progressSummary: string;
  nextStep: string;
  windowDays: number;
  recentCompleted: Array<{
    title: string;
    completedAt: string;
  }>;
  blockersAndWaiting: Array<{
    title: string;
    kind: 'overdue' | 'waiting';
    contact: string;
    waitDays: number;
    followUpDate: string;
    followUpCount: number;
  }>;
  nextActions: Array<{
    title: string;
    kind: 'task' | 'event';
    date: string;
    time: string;
    priority: string;
  }>;
  plainText: string;
  markdown: string;
}

export interface EffortLedgerProjectShare {
  projectId: string | null;
  projectName: string;
  minutes: number;
  hours: number;
  sharePct: number;
  estimatedMinutes: number;
}

export interface EffortLedger {
  period: 'week' | 'month';
  startDate: string;
  endDate: string;
  totalMinutes: number;
  totalHours: number;
  scheduledBlockMinutes: number;
  calendarMeetingMinutes: number;
  calendarDeepWorkMinutes: number;
  estimatedTaskMinutes: number;
  hasEstimatedData: boolean;
  estimationDisclaimer: string;
  projectShares: EffortLedgerProjectShare[];
  plannedVsFirefighting: {
    plannedCount: number;
    firefightingCount: number;
    plannedPct: number;
    firefightingPct: number;
  };
  fragmentation: {
    workingDays: number;
    totalMeetings: number;
    avgDailyMeetings: number;
    deepFocusBlocks90m: number;
    avgDailyDeepBlocks: number;
  };
}

export type ShutdownPlanSource = 'agent' | 'rule';
export type ShutdownRecommendedAction =
  | 'defer_tomorrow'
  | 'to_waiting'
  | 'keep_today'
  | 'complete'
  | 'drop';
export type ShutdownCommitAction =
  | 'postpone_tomorrow'
  | 'defer_tomorrow'
  | 'reschedule'
  | 'to_waiting'
  | 'done'
  | 'complete'
  | 'drop_today'
  | 'drop'
  | 'cancel'
  | 'keep'
  | 'keep_today';

export interface ShutdownTaskPlanFields {
  recommendedAction?: ShutdownRecommendedAction;
  recommendedReason?: string;
  recommendedWaitingFor?: string;
  recommendedFollowUpDate?: string;
}

export interface ShutdownCommitDecision {
  taskId?: string;
  id?: string;
  action: ShutdownCommitAction;
  dueDate?: string;
  waitingFor?: string;
  followUpDate?: string;
  scheduledDate?: string;
  baseVersion?: number;
}

export const ChangeBatchSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  projectId: z.string().nullable().default(null),
  actionName: z.string().min(1),
  via: ActionViaSchema,
  entries: z.array(ChangeBatchEntrySchema),
  summaryZh: z.string().default(''),
  undone: z.boolean().default(false),
  undoneAt: z.string().default(''),
  createdAt: z.string(),
});
export type ChangeBatch = z.infer<typeof ChangeBatchSchema>;

export const AuditLogSchema = z.object({
  id: z.number().int().optional(),
  actorId: z.string().min(1),
  via: ActionViaSchema,
  actionName: z.string().min(1),
  targetType: z.string().default(''),
  targetId: z.string().default(''),
  ok: z.boolean(),
  summaryZh: z.string().default(''),
  detail: z.record(z.unknown()).default({}),
  createdAt: z.string(),
});
export type AuditLog = z.infer<typeof AuditLogSchema>;

export const ApiTokenRecordSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1),
  prefix: z.string().min(1),
  scopes: z.array(TokenScopeSchema),
  allowDirectWrite: z.boolean().default(false),
  lastUsedAt: z.string().nullable().default(null),
  revokedAt: z.string().nullable().default(null),
  createdAt: z.string(),
});
export type ApiTokenRecord = z.infer<typeof ApiTokenRecordSchema>;

export function defaultModuleFlagsForRole(role: SystemRole): ModuleFlags {
  if (role === 'guest') {
    return { calendar: false, news: false, learning: false, apps: false };
  }
  return { calendar: true, news: true, learning: true, apps: true };
}

export function defaultAiPolicyForRole(role: SystemRole): AiPolicy {
  if (role === 'super_admin') {
    return {
      chat: true,
      directWrite: false,
      hostMemory: true,
      hostDocs: true,
      dailyLimit: 0,
      allowedModels: [],
    };
  }
  if (role === 'guest') {
    return {
      chat: false,
      directWrite: false,
      hostMemory: false,
      hostDocs: false,
      dailyLimit: 0,
      allowedModels: [],
    };
  }
  return {
    chat: true,
    directWrite: false,
    hostMemory: false,
    hostDocs: false,
    dailyLimit: 100,
    allowedModels: [],
  };
}
