import type {
  Actor,
  ActorCapabilities,
  SystemRole,
  ModuleFlags,
  AiPolicy,
  VoiceSttPublicView,
  CaptureItem,
  ProjectBrief,
  EffortLedger,
  ImpactAssessment,
  WaitContactRole,
} from '@workbench/shared';

export type {
  ActorCapabilities,
  VoiceSttPublicView,
  CaptureItem,
  ProjectBrief,
  EffortLedger,
  ImpactAssessment,
  WaitContactRole,
};

export type ViewId =
  | 'today'
  | 'calendar'
  | 'learning'
  | 'tasks'
  | 'projects'
  | 'board'
  | 'notes'
  | 'review'
  | 'apps'
  | 'news'
  | 'settings'
  | 'admin';

export interface ProjectItem {
  id: string;
  owner_id: string;
  name: string;
  client: string;
  type: string;
  stage: string;
  status: string;
  priority: string;
  risk: string;
  visibility: 'private' | 'shared';
  ai_scope_policy: 'normal' | 'isolated';
  modules_json: string;
  progress_summary: string;
  next_step: string;
  due_date: string;
  extra_json: string;
  version: number;
  created_at: string;
  updated_at: string;
  canEdit?: boolean;
}

export interface TaskItem {
  id: string;
  owner_id: string;
  project_id: string | null;
  title: string;
  module: string;
  status: string;
  priority: string;
  due_date: string;
  follow_up_date: string;
  waiting_for: string;
  wait_contact?: string;
  wait_contact_role?: WaitContactRole;
  follow_up_count?: number;
  last_followed_up_at?: string;
  estimated_minutes?: number;
  scheduled_date: string;
  scheduled_start: string;
  scheduled_end: string;
  pinned_top3_date: string;
  note: string;
  version: number;
  completed_at: string;
  created_at: string;
  updated_at: string;
  canEdit?: boolean;
}

export interface CalendarItem {
  id: string;
  kind: 'event' | 'task_block';
  masterId: string;
  projectId: string | null;
  title: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
  category: string;
  location: string;
  meetingUrl: string;
  rrule: string;
  note: string;
  source: string;
  readOnly: boolean;
  canEdit?: boolean;
  isRecurringInstance: boolean;
  status?: string;
  priority?: string;
  version: number;
}

export interface NoteItem {
  id: string;
  owner_id: string;
  project_id: string | null;
  category: string;
  content: string;
  pinned: number;
  version: number;
  created_at: string;
  updated_at: string;
  canEdit?: boolean;
}

export interface InboxSuggestionItem {
  id: string;
  projectId: string | null;
  actionName: string;
  status: 'pending' | 'confirmed' | 'ignored' | 'undone';
  source: Record<string, unknown>;
  payload: Record<string, unknown>;
  summaryZh: string;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChangeBatchEntryView {
  entityType: 'project' | 'task' | 'event' | 'note' | 'document' | 'inbox' | 'user' | 'settings' | 'capture';
  entityId: string;
  op: 'create' | 'update' | 'delete';
  beforeVersion: number;
  afterVersion: number;
  beforeRow: Record<string, unknown> | null;
  afterRow: Record<string, unknown> | null;
}

export interface ChangeBatchItem {
  id: string;
  projectId: string | null;
  actionName: string;
  via: string;
  entries: ChangeBatchEntryView[];
  summaryZh: string;
  undone: boolean;
  undoneAt: string;
  createdAt: string;
}

export interface LearningNoteEntry {
  id: string;
  quote?: string;
  text: string;
  createdAt: string;
}

export interface LearningDayItem {
  day: string;
  status: string;
  article: {
    title: string;
    domain?: string;
    category?: string;
    readMinutes?: number;
    minutes?: number;
    summary?: string;
    content?: string;
    sources?: Array<{ label?: string; url?: string }>;
    quiz?: Array<{
      q: string;
      prompt?: string;
      options: string[];
      answer: number;
      hint?: string;
      explanation?: string;
    }>;
  } | null;
  progress: {
    read?: boolean;
    favorite?: boolean;
    skipped?: boolean;
    rating?: '吃力' | '合适' | '轻松' | '';
    vaultSaved?: boolean;
    answers?: Record<string, number>;
    hints?: Record<string, boolean>;
    note?: string;
    notes?: LearningNoteEntry[];
  };
}

export interface NewsChatTurn {
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

export interface NewsArticleItem {
  id: string;
  version: number;
  title: string;
  titleZh?: string;
  originalTitle?: string;
  translation?: string;
  source: string;
  category: string;
  url: string;
  publishedAt: string;
  summary: string;
  overview?: string;
  analysis?: string;
  body?: string;
  tags?: string[];
  valueScore?: number | null;
  imageUrl?: string;
  read: boolean;
  favorite: boolean;
  later?: boolean;
  archived?: boolean;
  notes?: string;
  chat?: NewsChatTurn[];
}

export interface ApiTokenView {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  allowDirectWrite: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface AdminUserItem {
  id: string;
  username: string;
  displayName: string;
  role: SystemRole;
  status: 'active' | 'disabled';
  moduleFlags: ModuleFlags;
  aiPolicy: AiPolicy;
  createdAt: string;
  updatedAt: string;
}

export interface AuditLogItem {
  id: number;
  actor_id: string;
  via: string;
  action_name: string;
  target_type: string;
  target_id: string;
  ok: number;
  summary_zh: string;
  created_at: string;
}

export type FocusedEntityType = 'task' | 'project' | 'event' | 'note' | 'news' | 'review';

export interface FocusedEntityRef {
  type: FocusedEntityType;
  id: string;
}

export interface CalendarRangeRef {
  from: string;
  to: string;
}

export interface ChatToolTraceEntry {
  round: number;
  tool: string;
  ok: boolean;
  summary: string;
}

export interface AssistantFocusRound {
  roundId: string | null;
  via: 'top3_fill' | 'smart_schedule';
  ids?: string[];
  notice?: string;
  nonce: number;
}

export interface AiJobPublicView {
  id: string;
  jobId: string;
  scopeId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  stage: string;
  detail: string;
  round: number;
  elapsedMs: number;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  errorCode?: string;
  errorMessage?: string;
  userPreview?: string;
  result?: {
    reply?: string;
    createdAt?: string;
    roundId?: string;
    messageId?: number;
    suggestions?: Array<{ id?: string }>;
    appliedReceipts?: Array<{ batchId?: string; actionName: string; summaryZh: string }>;
    toolTrace?: ChatToolTraceEntry[];
    skippedCount?: number;
    suggestionNotice?: string;
  } | null;
}

export interface ChatMessageItem {
  id: number;
  scopeId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  attachments: Array<{ type: string; label?: string; mime?: string; sizeBytes?: number }>;
  createdAt: string;
}

export interface ConnectedAgentInfo {
  name: string;
  driver: string;
  version?: string;
  host?: string;
  updatedAt?: string;
}

export interface WorkspaceHealthMeta {
  snapshot: { enabled: boolean; count: number; lastAt: string | null; label: string };
  siyuan: { configured: boolean; connected: boolean; lastSyncAt: string | null; label: string };
}

export interface AppNavLink {
  id: string;
  name: string;
  url: string;
  wan?: string;
  lan?: string;
  tailnet?: string;
  icon?: string;
  category: string;
  desc: string;
  enabled: boolean;
  hidden?: boolean;
  builtin?: boolean;
}

export type CurrentActor = Actor;

export type LocalAgentMode =
  | 'disabled'
  | 'openai_compat'
  | 'cli_claude'
  | 'cli_codex'
  | 'cli_opencode';

export interface PublicLocalAgentConfig {
  mode: LocalAgentMode;
  name: string;
  endpoint: string;
  model: string;
  hasLocalToken: boolean;
  cliBin: string;
}

export interface DesktopNotificationPrefs {
  enabled: boolean;
  meetingBefore10m: boolean;
  eodReady: boolean;
}
