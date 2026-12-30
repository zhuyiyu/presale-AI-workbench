import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ApiError,
  apiFetch,
  buildStandaloneTargetUrl,
  executeAction,
  getStandaloneHandshakeOrigin,
  generateClientMutationId,
  setCsrfToken,
  setStandaloneHandshake,
  resolveApiTargetUrl,
  setStandaloneMode,
  todayYmdLocal,
  addDaysYmdLocal,
} from '../lib/api';
import {
  classifyActionSlices,
  createMutationRefreshCoordinator,
  type RefreshSliceKey,
} from './mutation-effects';
import { getDesktopModeInfo, sendDesktopNotification } from '../lib/desktop';
import { nextRecoveryDelayMs } from '../lib/assistant-job-recovery';
import {
  ASSISTANT_CHANNEL_POLL_INTERVAL_MS,
  createAiChannelGuard,
  DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT,
  isAiChannelStatusEvent,
  mergeAssistantChannelSnapshot,
  resolveAiConnectionView,
  resolveReadbackFailureSnapshot,
  resolveSseConnectEffects,
  shouldPollAssistantChannel,
  type AiChannelReadbackOptions,
  type AiChannelReceipt,
  type AiChannelReceiptInput,
  type AiChannelRequestTicket,
  type AiChannelSession,
  type AiConnectionView,
  type AiStatusRefreshResult,
  type AssistantChannelSnapshot,
  type AssistantChannelSnapshotPatch,
} from '../lib/assistant-connection';
import type { AiChannelDeploymentMode, AiChannelSource } from '@workbench/shared';
import { resolveBootstrapEntry } from '../lib/onboarding-flow';
import { loadWidgetConnectionAsync } from '../lib/offline/sync-queue';
import { resolveModuleEnabled, resolveStageTemplateEntries, stagesOfProjectType } from '@workbench/shared';
import type { BootstrapStatusResponse, QuoteSourceDescriptor, StageTemplateEntry } from '@workbench/shared';
import {
  quoteEntityVersionChanged,
  type QuoteChipState,
  type QuoteVersionSlices,
} from '../lib/selection-quote';
import type {
  ActorCapabilities,
  AiJobPublicView,
  ApiTokenView,
  AssistantFocusRound,
  CalendarItem,
  CalendarRangeRef,
  ChangeBatchItem,
  ConnectedAgentInfo,
  CurrentActor,
  FocusedEntityRef,
  InboxSuggestionItem,
  LearningDayItem,
  NewsArticleItem,
  NoteItem,
  ProjectItem,
  TaskItem,
  ViewId,
  VoiceSttPublicView,
  WorkspaceHealthMeta,
} from '../lib/types';

export const DEFAULT_VOICE_STATUS: VoiceSttPublicView = {
  configured: false,
  enabled: false,
  baseUrl: '',
  hasApiKey: false,
  apiKeyMask: '',
  model: 'whisper-1',
  language: 'zh-CN',
  hotwordCorrection: false,
  captureAutoSubmit: false,
};

function parseVoiceStatusFromSettings(settingsObj: Record<string, unknown> | null | undefined): VoiceSttPublicView {
  const raw = settingsObj?.voice_stt;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_VOICE_STATUS;
  }
  const obj = raw as Record<string, unknown>;
  const configured = Boolean(obj.configured);
  return {
    configured,
    enabled: configured && Boolean(obj.enabled),
    baseUrl: typeof obj.baseUrl === 'string' ? obj.baseUrl : '',
    hasApiKey: Boolean(obj.hasApiKey),
    apiKeyMask: typeof obj.apiKeyMask === 'string' ? obj.apiKeyMask : '',
    model: typeof obj.model === 'string' && obj.model ? obj.model : 'whisper-1',
    language: typeof obj.language === 'string' && obj.language ? obj.language : 'zh-CN',
    hotwordCorrection: Boolean(obj.hotwordCorrection),
    captureAutoSubmit: Boolean(obj.captureAutoSubmit),
  };
}

const DEFAULT_CAPABILITIES: ActorCapabilities = {
  hostMemory: false,
  hostDocs: false,
  directWrite: false,
  manageAccounts: false,
  shareProjects: false,
  viewAuditLogs: false,
};

export interface ToastNotice {
  id: number;
  message: string;
  tone: 'success' | 'error' | 'warning';
}

export interface ReviewLocateTarget {
  mode: 'week' | 'month' | null;
  dateYmd: string | null;
  nonce: number;
}

export interface FocusLocateTarget {
  taskId: string | null;
  nonce: number;
}

function mondayYmdOf(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
  return addDaysYmdLocal(ymd, -((dt.getUTCDay() + 6) % 7));
}

function validCalendarDate(y: number, m: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return m >= 1 && m <= 12 && dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseReviewLocateTarget(raw?: string | null): { mode: 'week' | 'month' | null; dateYmd: string | null } {
  const text = (raw ?? '').trim();
  if (!text) return { mode: null, dateYmd: null };
  const tagged = /(?:review:)?(week|month):(\d{4}-\d{2}(?:-\d{2})?|\d{4}-W\d{1,2})/i.exec(text);
  const bare = /^(\d{4}-\d{2}(?:-\d{2})?)$/.exec(text);
  const kind = tagged ? (tagged[1] ?? '').toLowerCase() : bare ? (bare[1]?.length === 7 ? 'month' : 'week') : '';
  const token = tagged ? tagged[2] : bare ? bare[1] : undefined;
  if (!token) return { mode: null, dateYmd: null };
  if (kind === 'week' && token.includes('-W')) {
    const [yStr, wStr] = token.split('-W');
    const y = Number(yStr), w = Number(wStr);
    if (!y || w < 1 || w > 53) return { mode: null, dateYmd: null };
    const jan4 = new Date(Date.UTC(y, 0, 4));
    const monday = new Date(Date.UTC(y, 0, 4 - ((jan4.getUTCDay() + 6) % 7) + (w - 1) * 7));
    return { mode: 'week', dateYmd: monday.toISOString().slice(0, 10) };
  }
  const [yStr = '', mStr = '', dStr] = token.split('-');
  const y = Number(yStr), m = Number(mStr), d = Number(dStr ?? '1');
  if (!validCalendarDate(y, m, d)) return { mode: null, dateYmd: null };
  const ymd = `${yStr}-${mStr}-${String(d).padStart(2, '0')}`;
  return kind === 'month' ? { mode: 'month', dateYmd: `${yStr}-${mStr}-01` } : { mode: 'week', dateYmd: mondayYmdOf(ymd) };
}

export function resolveFocusLocateTaskId(raw?: string | null): string | null {
  const v = (raw ?? '').trim();
  if (!v || v === 'focus' || v === 'today' || v === 'top3' || v.endsWith(':focus')) return null;
  if (v.startsWith('focus:')) {
    const rest = v.slice(6).trim();
    return rest && rest !== 'focus' && !rest.endsWith(':focus') ? rest : null;
  }
  return v;
}

interface ModelCatalogItem {
  id: string;
  label: string;
  group?: string;
}

interface WorkbenchFeatures {
  enterpriseAdmin: boolean;
  projectSharing: boolean;
  multiAccountRbac: boolean;
}

export type LazySliceId = 'notes' | 'learning' | 'news' | 'tokens' | 'changes';

type SliceId =
  | 'projects'
  | 'tasks'
  | 'events'
  | 'inbox'
  | 'settings'
  | LazySliceId;

interface BootstrapResponse {
  ok?: boolean;
  today?: string;
  projects?: ProjectItem[];
  tasks?: TaskItem[];
  events?: CalendarItem[];
  inbox?: InboxSuggestionItem[];
  settings?: Record<string, unknown>;
  healthMeta?: WorkspaceHealthMeta | null;
  aiStatus?: {
    source?: AiChannelSource;
    configured?: boolean;
    online?: boolean;
    localVerified?: boolean;
    deploymentMode?: AiChannelDeploymentMode;
    localBridgeAllowed?: boolean;
    localCliAllowed?: boolean;
    agentDisplayName?: string;
    catalog?: { defaultModel?: string; models?: ModelCatalogItem[] };
    connectedAgent?: ConnectedAgentInfo | null;
  };
  unreadLearningCount?: number;
  pendingCaptureCount?: number;
  recentChangeCount?: number;
  latestActiveChange?: ChangeBatchItem | null;
}

export type GlobalModalId =
  | null
  | 'new_task'
  | 'new_project'
  | 'eod_summary'
  | 'stage_templates'
  | 'quick_capture'
  | 'daily_shutdown';

export interface StandaloneLockIssue {
  code: 'standalone_lock_corrupt' | 'standalone_lock_conflict';
  message: string;
}

export function extractStandaloneLockIssue(err: unknown): StandaloneLockIssue | null {
  if (!(err instanceof ApiError)) return null;
  if (err.code === 'standalone_lock_corrupt') return { code: 'standalone_lock_corrupt', message: '口令锁状态损坏，已保持锁定，需要恢复' };
  if (err.code === 'standalone_lock_conflict' && !(err.message ?? '').includes('已变更')) return { code: 'standalone_lock_conflict', message: '口令锁状态冲突，已保持锁定，需要恢复' };
  return null;
}

export function resolveStandaloneBootLockState(
  mode: { standaloneDesktop?: boolean; standaloneLockEnabled?: boolean },
  bootstrapError?: unknown
): { locked: boolean; issue: StandaloneLockIssue | null } {
  const issue = extractStandaloneLockIssue(bootstrapError);
  if (issue) return { locked: true, issue };
  if (bootstrapError instanceof ApiError && bootstrapError.code === 'standalone_lock_enabled') return { locked: true, issue: null };
  return { locked: Boolean(mode.standaloneLockEnabled), issue: null };
}

export function resolveStandaloneUiMode(input: {
  standaloneDesktop: boolean;
  standaloneLockEnabled: boolean;
  standaloneLockIssue: StandaloneLockIssue | null;
}): 'recovery' | 'unlock' | 'normal' {
  if (!input.standaloneDesktop) return 'normal';
  if (input.standaloneLockIssue) return 'recovery';
  return input.standaloneLockEnabled ? 'unlock' : 'normal';
}

interface WorkbenchContextValue {
  booting: boolean;
  logoutError: string | null;
  clearLogoutError: () => void;
  edition: 'personal' | 'enterprise';
  standaloneDesktop: boolean;
  standaloneLockEnabled: boolean;
  standaloneLockIssue: StandaloneLockIssue | null;
  setStandaloneLockIssue: (issue: StandaloneLockIssue | null) => void;
  applyStandaloneLockState: (next: { enabled: boolean; configured: boolean }) => void;
  refreshAuthMode: (opts?: { rethrow?: boolean }) => Promise<void>;
  bootstrapGate: BootstrapStatusResponse | null;
  dismissBootstrapGate: () => void;
  completeBootstrap: (result: { csrfToken?: string }) => Promise<void>;
  pairingRequired: boolean;
  features: WorkbenchFeatures;
  actor: CurrentActor | null;
  capabilities: ActorCapabilities;
  activeView: ViewId;
  setActiveView: (view: ViewId) => void;
  viewSubLabel: string;
  setViewSubLabel: (label: string) => void;
  selectedProjectId: string | null;
  setSelectedProjectId: (id: string | null) => void;
  preservedAssistantProjectId: string | null;
  clearPreservedAssistantProject: () => void;
  focusedEntity: FocusedEntityRef | null;
  setFocusedEntity: (ref: FocusedEntityRef | null) => void;
  calendarRange: CalendarRangeRef | null;
  setCalendarRange: (range: CalendarRangeRef | null) => void;
  assistantOpen: boolean;
  setAssistantOpen: (open: boolean) => void;
  mobileSidebarOpen: boolean;
  setMobileSidebarOpen: (open: boolean) => void;
  reviewEditMode: boolean;
  setReviewEditMode: (editing: boolean) => void;
  assistantScopeMode: 'global' | 'project';
  setAssistantScopeMode: React.Dispatch<React.SetStateAction<'global' | 'project'>>;
  quoteChip: QuoteChipState | null;
  quoteContextGeneration: number;
  invalidateQuoteContext: () => void;
  isQuoteSourceCurrent: (source: QuoteSourceDescriptor | null) => boolean;
  applyQuoteChip: (input: { kind: QuoteChipState['kind']; text?: string; source?: QuoteSourceDescriptor | null }) => void;
  clearQuoteChip: () => void;
  recordQuoteSourceMeta: (source: QuoteSourceDescriptor, generation: number, ownerKey?: string) => void;
  releaseQuoteSourceMeta: (ownerKey?: string) => void;
  assistantDraftPrefill: string;
  setAssistantDraftPrefill: (text: string) => void;
  assistantFocusRound: AssistantFocusRound | null;
  setAssistantFocusRound: React.Dispatch<React.SetStateAction<AssistantFocusRound | null>>;
  /** Lightweight shared UI trigger: Topbar buttons open view-owned modals through this. */
  globalModal: GlobalModalId;
  setGlobalModal: (modal: GlobalModalId) => void;
  /** Non-empty text is auto-sent by AssistantPanel (quick prompt pills / Notes 交给 AI), then cleared. */
  assistantAutoSend: string;
  setAssistantAutoSend: (text: string) => void;
  highlightedId: string | null;
  reviewLocateTarget: ReviewLocateTarget | null;
  consumeReviewLocateTarget: (nonce: number) => void;
  focusLocateTarget: FocusLocateTarget | null;
  locateEntity: (entityType: string, entityId?: string, projectId?: string | null) => void;
  subscribeAiJobEvent: (
    listener: (type: string, data: Record<string, unknown>) => void
  ) => () => void;

  // Data slices
  projects: ProjectItem[];
  tasks: TaskItem[];
  events: CalendarItem[];
  notes: NoteItem[];
  inbox: InboxSuggestionItem[];
  changes: ChangeBatchItem[];
  learningDays: LearningDayItem[];
  unreadLearningCount: number;
  pendingCaptureCount: number;
  recentChangeCount: number;
  newsItems: NewsArticleItem[];
  patchNewsItem: (id: string, patch: Partial<NewsArticleItem>) => void;
  settings: Record<string, unknown>;
  voiceStatus: VoiceSttPublicView;
  updateVoiceStatus: (next: VoiceSttPublicView) => void;
  navigateToVoiceSettings: () => void;
  navigateToAgentSettings: (section?: 'local' | 'external') => void;
  refreshPendingCaptureCount: () => Promise<void>;
  eodReadyNotice: { visible: boolean; message: string } | null;
  dismissEodReadyNotice: () => void;
  stageTemplateEntries: StageTemplateEntry[];
  projectTypes: string[];
  getStagesForType: (type: string) => readonly string[];
  tokens: ApiTokenView[];
  channelOnline: boolean;
  aiChannel: AssistantChannelSnapshot;
  aiConnection: AiConnectionView;
  aiConfigVersion: number;
  connectedAgent: ConnectedAgentInfo | null;
  healthMeta: WorkspaceHealthMeta | null;
  models: ModelCatalogItem[];
  defaultModel: string;
  sseStatus: 'connecting' | 'connected' | 'offline';
  pendingSyncNotice: boolean;
  applyPendingSync: () => Promise<void>;

  // Actions
  refreshAll: () => Promise<void>;
  refreshActor: (opts?: { rethrow?: boolean }) => Promise<void>;
  refreshAiStatus: (opts?: { rethrow?: boolean }) => Promise<AiStatusRefreshResult>;
  readbackAiChannel: (opts?: AiChannelReadbackOptions) => Promise<AiStatusRefreshResult>;
  commitAiReceipt: (
    input: AiChannelReceiptInput,
    expected?: AiChannelSession | AiChannelRequestTicket
  ) => boolean;
  clearAiReceipt: () => void;
  accountGeneration: number;
  getAccountSession: () => { generation: number; userId: string | null };
  getAiChannelSnapshot: () => AssistantChannelSnapshot;
  getAiChannelSession: () => AiChannelSession;
  isAiChannelSessionCurrent: (session: AiChannelSession) => boolean;
  markAiConfigChanged: () => AiChannelSession;
  beginAiStatusRequest: () => AiChannelRequestTicket;
  isAiStatusRequestCurrent: (ticket: AiChannelRequestTicket) => boolean;
  applyAiSnapshot: (
    snap: AssistantChannelSnapshotPatch & {
      connectedAgent?: ConnectedAgentInfo | null;
      catalog?: { defaultModel?: string; models?: ModelCatalogItem[] };
    },
    expected?: AiChannelRequestTicket | AiChannelSession
  ) => boolean;
  refreshSlice: (slice: SliceId) => Promise<void>;
  ensureSliceLoaded: (slice: LazySliceId) => Promise<void>;
  beginBulkRefresh: () => { coordinator: ReturnType<typeof createMutationRefreshCoordinator>; generation: number; userId: string | null };
  flushBulkRefresh: (handle?: { coordinator: ReturnType<typeof createMutationRefreshCoordinator>; generation: number; userId: string | null }) => Promise<void>;
  refreshSlicesCoordinated: (slices: RefreshSliceKey[]) => Promise<void>;
  runAction: <T = Record<string, unknown>>(
    actionName: string,
    payload: Record<string, unknown>,
    options?: { baseVersion?: number; toastMessage?: string; silent?: boolean; involvesCapture?: boolean }
  ) => Promise<{ ok: true; actionName: string; batchId?: string; data: T }>;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  showToast: (message: string, tone?: 'success' | 'error' | 'warning') => void;
  toasts: ToastNotice[];
}

export interface QuoteContextIdentity { userId: string | null; accountGeneration: number; effectiveScopeId: string; view: string; projectId: string | null; focusedEntityKey: string | null }
export function quoteContextKeyOf(ctx: QuoteContextIdentity): string {
  return [ctx.userId ?? '', ctx.accountGeneration, ctx.effectiveScopeId, ctx.view, ctx.projectId ?? '', ctx.focusedEntityKey ?? ''].join('|');
}
export function quoteSourceVersionMatches(source: QuoteSourceDescriptor | null, slices: QuoteVersionSlices): boolean {
  if (!source) return true;
  const hit = source.entityType === 'event'
    ? (slices.events ?? []).find((e) => (e.masterId ?? e.id) === source.entityId)
    : (source.entityType === 'task'
      ? slices.tasks ?? []
      : source.entityType === 'note'
        ? slices.notes ?? []
        : source.entityType === 'news'
          ? slices.newsItems ?? []
          : slices.projects ?? []).find((x) => x.id === source.entityId);
  return !hit || hit.version === source.version;
}
export interface QuoteSourceMeta { source: QuoteSourceDescriptor; contextKey: string; generation: number }
export function quoteSourceMetaVersionChanged(meta: QuoteSourceMeta | null, contextKey: string, slices: QuoteVersionSlices): boolean {
  if (!meta || meta.contextKey !== contextKey) return false;
  return !quoteSourceVersionMatches(meta.source, slices);
}
export type QuoteSourceMetaMap = Record<string, QuoteSourceMeta>;
export function anyTrackedQuoteSourceChanged(tracked: QuoteSourceMetaMap, contextKey: string, slices: QuoteVersionSlices): boolean {
  return Object.values(tracked).some((meta) => quoteSourceMetaVersionChanged(meta, contextKey, slices));
}

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export function shouldAutoCloseAssistantOnViewportChange(
  wasCompact: boolean,
  isCompact: boolean
): boolean {
  return !wasCompact && isCompact;
}

function isUserCurrentlyEditing(reviewEditMode: boolean): boolean {
  if (reviewEditMode) return true;
  if (typeof document === 'undefined') return false;
  if (document.querySelector('[role="dialog"]')) return true;
  const active = document.activeElement as HTMLElement | null;
  if (!active) return false;
  const tag = active.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = ((active as HTMLInputElement).type || 'text').toLowerCase();
    if (
      type === 'checkbox' ||
      type === 'radio' ||
      type === 'button' ||
      type === 'submit' ||
      type === 'reset' ||
      type === 'file'
    ) {
      return false;
    }
    return true;
  }
  if (active.isContentEditable) return true;
  return false;
}

function initialViewFromPath(): ViewId {
  if (typeof window === 'undefined') return 'today';
  try {
    const pending = window.localStorage.getItem('wb_widget_nav_view');
    if (pending === 'tasks' || pending === 'calendar') {
      window.localStorage.removeItem('wb_widget_nav_view');
      return pending;
    }
  } catch {
    // ignore storage errors
  }
  const p = window.location.pathname;
  if (p.startsWith('/admin')) return 'admin';
  if (p.startsWith('/calendar')) return 'calendar';
  if (p.startsWith('/tasks')) return 'tasks';
  if (p.startsWith('/settings')) return 'settings';
  return 'today';
}

export function WorkbenchProvider({ children }: { children: React.ReactNode }) {
  const [booting, setBooting] = useState(true);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const clearLogoutError = useCallback(() => setLogoutError(null), []);
  const [bootstrapGate, setBootstrapGate] = useState<BootstrapStatusResponse | null>(null);
  const [pairingRequired, setPairingRequired] = useState(false);
  const [edition, setEdition] = useState<'personal' | 'enterprise'>('personal');
  const [standaloneDesktop, setStandaloneDesktop] = useState(false);
  const [standaloneLockEnabled, setStandaloneLockEnabled] = useState(false);
  const [standaloneLockIssue, setStandaloneLockIssue] = useState<StandaloneLockIssue | null>(null);
  const [features, setFeatures] = useState<WorkbenchFeatures>({
    enterpriseAdmin: false,
    projectSharing: false,
    multiAccountRbac: false,
  });
  const [actor, setActor] = useState<CurrentActor | null>(null);
  const [capabilities, setCapabilities] = useState<ActorCapabilities>(DEFAULT_CAPABILITIES);
  const [activeView, setActiveViewRaw] = useState<ViewId>(initialViewFromPath);
  const [viewSubLabel, setViewSubLabel] = useState('');
  const [selectedProjectId, setSelectedProjectIdRaw] = useState<string | null>(null);
  const selectedProjectIdRef = useRef<string | null>(null);
  selectedProjectIdRef.current = selectedProjectId;
  const [preservedAssistantProjectId, setPreservedAssistantProjectId] = useState<string | null>(null);
  const preserveAssistantProjectRef = useRef(false);
  const setSelectedProjectId = useCallback((id: string | null) => {
    selectedProjectIdRef.current = id;
    setSelectedProjectIdRaw(id);
    setPreservedAssistantProjectId(null);
  }, []);
  const clearPreservedAssistantProject = useCallback(() => setPreservedAssistantProjectId(null), []);
  const [assistantScopeMode, setAssistantScopeMode] = useState<'global' | 'project'>('global');
  const [focusedEntity, setFocusedEntity] = useState<FocusedEntityRef | null>(null);
  const [calendarRange, setCalendarRange] = useState<CalendarRangeRef | null>(null);
  const [assistantOpen, setAssistantOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth > 1000 : true
  );
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [reviewEditMode, setReviewEditMode] = useState(false);
  const [quoteChip, setQuoteChip] = useState<QuoteChipState | null>(null);
  const [quoteContextGeneration, setQuoteContextGeneration] = useState(0);
  const [lastQuoteSourceMeta, setLastQuoteSourceMeta] = useState<QuoteSourceMetaMap>({});
  const [assistantDraftPrefill, setAssistantDraftPrefill] = useState('');
  const [assistantFocusRound, setAssistantFocusRound] = useState<AssistantFocusRound | null>(null);
  const [globalModal, setGlobalModal] = useState<GlobalModalId>(null);
  const [assistantAutoSend, setAssistantAutoSend] = useState('');
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [reviewLocateTarget, setReviewLocateTarget] = useState<ReviewLocateTarget | null>(null);
  const consumeReviewLocateTarget = useCallback((nonce: number) => {
    setReviewLocateTarget((prev) => (prev && prev.nonce === nonce ? null : prev));
  }, []);
  const [focusLocateTarget, setFocusLocateTarget] = useState<FocusLocateTarget | null>(null);
  const locateNonceRef = useRef(0);

  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [events, setEvents] = useState<CalendarItem[]>([]);
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [inbox, setInbox] = useState<InboxSuggestionItem[]>([]);
  const [changes, setChanges] = useState<ChangeBatchItem[]>([]);
  const [learningDays, setLearningDays] = useState<LearningDayItem[]>([]);
  const [unreadLearningCount, setUnreadLearningCount] = useState(0);
  const [recentChangeCount, setRecentChangeCount] = useState(0);
  const [pendingCaptureCount, setPendingCaptureCount] = useState(0);
  const [eodReadyNotice, setEodReadyNotice] = useState<{ visible: boolean; message: string } | null>(null);
  const [newsItems, setNewsItems] = useState<NewsArticleItem[]>([]);
  const patchNewsItem = useCallback((id: string, patch: Partial<NewsArticleItem>) => {
    setNewsItems((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }, []);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [voiceStatus, setVoiceStatus] = useState<VoiceSttPublicView>(DEFAULT_VOICE_STATUS);
  const [tokens, setTokens] = useState<ApiTokenView[]>([]);
  const [aiChannel, setAiChannel] = useState<AssistantChannelSnapshot>(
    DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT
  );
  const [aiReceipt, setAiReceipt] = useState<AiChannelReceipt | null>(null);
  const [aiConfigVersion, setAiConfigVersion] = useState(0);
  const [connectedAgent, setConnectedAgent] = useState<ConnectedAgentInfo | null>(null);
  const [healthMeta, setHealthMeta] = useState<WorkspaceHealthMeta | null>(null);
  const [models, setModels] = useState<ModelCatalogItem[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [sseStatus, setSseStatus] = useState<'connecting' | 'connected' | 'offline'>('connecting');
  const [pendingSyncNotice, setPendingSyncNotice] = useState(false);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);

  const activeViewRef = useRef<ViewId>(activeView);
  const aiJobListenersRef = useRef<Set<(type: string, data: Record<string, unknown>) => void>>(
    new Set()
  );
  const subscribeAiJobEvent = useCallback(
    (listener: (type: string, data: Record<string, unknown>) => void) => {
      aiJobListenersRef.current.add(listener);
      return () => {
        aiJobListenersRef.current.delete(listener);
      };
    },
    []
  );
  activeViewRef.current = activeView;
  const reviewEditRef = useRef(reviewEditMode);
  reviewEditRef.current = reviewEditMode;
  const settingsRef = useRef<Record<string, unknown>>(settings);
  settingsRef.current = settings;
  const toastIdRef = useRef(1);
  const accountGenerationRef = useRef(0);
  const [accountGeneration, setAccountGeneration] = useState(0);
  const accountAbortRef = useRef<AbortController>(new AbortController());
  const actorUserIdRef = useRef<string | null>(null);
  const aiChannelGuardRef = useRef(createAiChannelGuard());
  const aiChannelRef = useRef<AssistantChannelSnapshot>(DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT);
  const aiReceiptRef = useRef<AiChannelReceipt | null>(null);
  const currentAiAccount = useCallback(
    () => ({ generation: accountGenerationRef.current, userId: actorUserIdRef.current }),
    []
  );
  const commitAiChannel = useCallback((next: AssistantChannelSnapshot) => {
    aiChannelRef.current = next;
    setAiChannel(next);
  }, []);
  const getAiChannelSnapshot = useCallback(() => aiChannelRef.current, []);
  const getAiChannelSession = useCallback(
    () => aiChannelGuardRef.current.captureSession(currentAiAccount()),
    [currentAiAccount]
  );
  const isAiChannelSessionCurrent = useCallback(
    (session: AiChannelSession) =>
      aiChannelGuardRef.current.isSessionCurrent(currentAiAccount(), session),
    [currentAiAccount]
  );
  const commitAiReceipt = useCallback(
    (input: AiChannelReceiptInput, expected?: AiChannelSession | AiChannelRequestTicket): boolean => {
      const account = currentAiAccount();
      if (expected) {
        if (!aiChannelGuardRef.current.isSessionCurrent(account, expected)) return false;
        if ('requestOrder' in expected && !aiChannelGuardRef.current.isRequestCurrent(account, expected)) {
          return false;
        }
      }
      const session = aiChannelGuardRef.current.captureSession(account);
      const receipt: AiChannelReceipt = {
        ...input,
        generation: session.generation,
        userId: session.userId,
        configVersion: session.configVersion,
        requestOrder: aiChannelGuardRef.current.currentRequestOrder(),
      };
      aiReceiptRef.current = receipt;
      setAiReceipt(receipt);
      return true;
    },
    [currentAiAccount]
  );
  const clearAiReceipt = useCallback(() => {
    aiReceiptRef.current = null;
    setAiReceipt(null);
  }, []);
  const markAiConfigChanged = useCallback((): AiChannelSession => {
    aiChannelGuardRef.current.bumpConfigVersion();
    aiReceiptRef.current = null;
    setAiReceipt(null);
    setAiConfigVersion((v) => v + 1);
    return aiChannelGuardRef.current.captureSession(currentAiAccount());
  }, [currentAiAccount]);
  const aiConnection = useMemo<AiConnectionView>(
    () => resolveAiConnectionView(aiChannel, aiReceipt, getAiChannelSession()),
    [aiChannel, aiReceipt, aiConfigVersion, accountGeneration, actor?.userId, getAiChannelSession]
  );
  const channelOnline = aiConnection.online;
  const beginAiStatusRequest = useCallback(
    () => aiChannelGuardRef.current.beginRequest(currentAiAccount()),
    [currentAiAccount]
  );
  const isAiStatusRequestCurrent = useCallback(
    (ticket: AiChannelRequestTicket) =>
      aiChannelGuardRef.current.isRequestCurrent(currentAiAccount(), ticket),
    [currentAiAccount]
  );
  const makeCoordinatorRef = useRef<(() => ReturnType<typeof createMutationRefreshCoordinator>) | null>(null);
  const mutationCoordinatorRef = useRef<ReturnType<typeof createMutationRefreshCoordinator> | null>(null);
  const activeBulkRef = useRef<{ coordinator: ReturnType<typeof createMutationRefreshCoordinator>; generation: number; userId: string | null } | null>(null);
  const dirtyWhileEditingRef = useRef<Set<RefreshSliceKey>>(new Set());
  const loadedSlicesRef = useRef<Set<string>>(new Set());
  const quoteContextGenerationRef = useRef(0);
  const quoteApplySeqRef = useRef(0);
  const quoteContextKeyRef = useRef('');
  const quoteVersionSlicesRef = useRef<QuoteVersionSlices>({ tasks, events, notes, projects, newsItems });
  quoteVersionSlicesRef.current = { tasks, events, notes, projects, newsItems };
  const invalidateQuoteContext = useCallback(() => {
    quoteContextGenerationRef.current += 1; setQuoteContextGeneration(quoteContextGenerationRef.current); setQuoteChip(null); setLastQuoteSourceMeta({});
  }, []);
  const recordQuoteSourceMeta = useCallback((source: QuoteSourceDescriptor, generation: number, ownerKey = 'default') => {
    setLastQuoteSourceMeta((prev) => ({ ...prev, [ownerKey]: { source, contextKey: quoteContextKeyRef.current, generation } }));
  }, []);
  const releaseQuoteSourceMeta = useCallback((ownerKey?: string) => {
    setLastQuoteSourceMeta((prev) => {
      if (!ownerKey) return Object.keys(prev).length ? {} : prev;
      if (!(ownerKey in prev)) return prev;
      const next = { ...prev }; delete next[ownerKey]; return next;
    });
  }, []);
  const isQuoteSourceCurrent = useCallback((source: QuoteSourceDescriptor | null) => quoteSourceVersionMatches(source, quoteVersionSlicesRef.current), []);
  // 统一权威上下文键：账号/会话范围/视图/项目/业务焦点；切换即递增代次并清空引用芯片。
  const effectiveScopeId = assistantScopeMode === 'project' && selectedProjectId ? `project:${selectedProjectId}` : 'global';
  const quoteContextKey = quoteContextKeyOf({
    userId: actor?.userId ?? null, accountGeneration, effectiveScopeId, view: activeView, projectId: selectedProjectId,
    focusedEntityKey: focusedEntity ? `${focusedEntity.type}:${focusedEntity.id}` : null,
  });
  quoteContextKeyRef.current = quoteContextKey;
  const prevQuoteContextKeyRef = useRef(quoteContextKey);
  useEffect(() => {
    if (prevQuoteContextKeyRef.current === quoteContextKey) return;
    prevQuoteContextKeyRef.current = quoteContextKey;
    invalidateQuoteContext();
  }, [quoteContextKey, invalidateQuoteContext]);
  // 来源版本变化同样递增统一代次（清浮条/芯片/提示并丢弃晚到回调）；芯片已清理时仍按最近记录来源核验版本。
  useEffect(() => {
    const slices = { tasks, events, notes, projects, newsItems };
    if (quoteChip && quoteEntityVersionChanged(quoteChip, slices)) invalidateQuoteContext();
    else if (anyTrackedQuoteSourceChanged(lastQuoteSourceMeta, quoteContextKey, slices)) {
      setLastQuoteSourceMeta({});
      invalidateQuoteContext();
    }
  }, [tasks, events, notes, projects, newsItems, quoteChip, lastQuoteSourceMeta, quoteContextKey, invalidateQuoteContext]);
  // 新闻模块关闭/失权时立即撤销新闻引用芯片与待应用来源
  const newsModuleEnabled = resolveModuleEnabled(actor, 'news');
  useEffect(() => {
    if (newsModuleEnabled) return;
    const hasNewsChip = quoteChip?.source?.entityType === 'news';
    const hasTrackedNews = Object.values(lastQuoteSourceMeta).some((m) => m.source.entityType === 'news');
    if (hasNewsChip || hasTrackedNews) invalidateQuoteContext();
  }, [newsModuleEnabled, quoteChip, lastQuoteSourceMeta, invalidateQuoteContext]);
  const applyQuoteChip = useCallback((input: { kind: QuoteChipState['kind']; text?: string; source?: QuoteSourceDescriptor | null }) => {
    quoteApplySeqRef.current += 1;
    setQuoteChip({
      kind: input.kind,
      text: input.kind === 'verified' ? input.text ?? '' : '',
      source: input.kind === 'verified' ? input.source ?? null : null,
      binding: { userId: actor?.userId ?? null, accountGeneration, view: activeView, projectId: selectedProjectId, focusedEntityKey: focusedEntity ? `${focusedEntity.type}:${focusedEntity.id}` : null },
      generation: quoteContextGenerationRef.current, applySeq: quoteApplySeqRef.current,
    });
  }, [actor?.userId, accountGeneration, activeView, selectedProjectId, focusedEntity]);
  const clearQuoteChip = useCallback(() => setQuoteChip(null), []);

  const showToast = useCallback((message: string, tone: 'success' | 'error' | 'warning' = 'success') => {
    const id = toastIdRef.current++;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, tone === 'warning' ? 6000 : 2400);
  }, []);

  // Automatically reset reviewEditMode=false when switching away from review view
  const setActiveView = useCallback((view: ViewId) => {
    if (activeViewRef.current !== view) {
      setViewSubLabel('');
    }
    setActiveViewRaw(view);
    if (view !== 'review') {
      setReviewEditMode(false);
    }
    if (view !== 'projects') {
      const preserve = preserveAssistantProjectRef.current;
      preserveAssistantProjectRef.current = false;
      const leavingProjectId = selectedProjectIdRef.current;
      setPreservedAssistantProjectId((prev) => (preserve ? (leavingProjectId ?? prev) : null));
      selectedProjectIdRef.current = null;
      setSelectedProjectIdRaw(null);
    } else {
      preserveAssistantProjectRef.current = false;
      setPreservedAssistantProjectId(null);
    }
    setFocusedEntity(null);
    setMobileSidebarOpen(false);
    if (typeof window !== 'undefined') {
      const targetPath = view === 'admin' ? '/admin' : view === 'calendar' ? '/calendar' : '/';
      if (window.location.pathname !== targetPath && window.location.pathname !== '/login') {
        window.history.replaceState(null, '', targetPath);
      }
    }
  }, []);

  // Keep the assistant docked on desktop/tablet (>= 1001px) and force-close the
  // fixed drawer scrim only when crossing from desktop (> 1000px) into <= 1000px,
  // so mobile height-only resizes (e.g. soft keyboard open) never unmount the drawer.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(max-width: 1000px)');
    let wasCompact = mql.matches;
    if (wasCompact) setAssistantOpen(false);
    const handleViewportChange = () => {
      const isCompact = mql.matches;
      if (shouldAutoCloseAssistantOnViewportChange(wasCompact, isCompact)) {
        setAssistantOpen(false);
      }
      wasCompact = isCompact;
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleViewportChange);
    } else {
      mql.addListener(handleViewportChange);
    }
    window.addEventListener('resize', handleViewportChange);
    return () => {
      if (typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', handleViewportChange);
      } else {
        mql.removeListener(handleViewportChange);
      }
      window.removeEventListener('resize', handleViewportChange);
    };
  }, []);

  const refreshSlice = useCallback(async (slice: SliceId) => {
    const gen = accountGenerationRef.current;
    const signal = accountAbortRef.current.signal;
    const today = todayYmdLocal();
    if (slice === 'projects') {
      const res = await apiFetch<{ projects: ProjectItem[] }>('/api/projects', { signal });
      if (gen !== accountGenerationRef.current) return;
      setProjects(res.projects);
    } else if (slice === 'tasks') {
      const res = await apiFetch<{ tasks: TaskItem[] }>(`/api/tasks?today=${today}`, { signal });
      if (gen !== accountGenerationRef.current) return;
      setTasks(res.tasks);
    } else if (slice === 'events') {
      const from = addDaysYmdLocal(today, -15);
      const to = addDaysYmdLocal(today, 45);
      const res = await apiFetch<{ items: CalendarItem[] }>(
        `/api/calendar/range?from=${from}&to=${to}`,
        { signal }
      );
      if (gen !== accountGenerationRef.current) return;
      setEvents(res.items);
    } else if (slice === 'notes') {
      const res = await apiFetch<{ notes: NoteItem[] }>('/api/notes', { signal });
      if (gen !== accountGenerationRef.current) return;
      setNotes(res.notes);
    } else if (slice === 'inbox') {
      const res = await apiFetch<{ items: InboxSuggestionItem[] }>('/api/inbox?status=pending', { signal });
      if (gen !== accountGenerationRef.current) return;
      setInbox(res.items);
    } else if (slice === 'changes') {
      const res = await apiFetch<{ batches: ChangeBatchItem[] }>('/api/changes?limit=30', { signal });
      if (gen !== accountGenerationRef.current) return;
      const batches = res.batches ?? [];
      setChanges(batches);
      setRecentChangeCount(batches.filter((c) => !c.undone).length);
    } else if (slice === 'settings') {
      const res = await apiFetch<{ settings: Record<string, unknown> }>('/api/settings', { signal });
      if (gen !== accountGenerationRef.current) return;
      setSettings(res.settings);
      setVoiceStatus(parseVoiceStatusFromSettings(res.settings));
    } else if (slice === 'tokens') {
      const res = await apiFetch<{ tokens: ApiTokenView[] }>('/api/tokens', { signal });
      if (gen !== accountGenerationRef.current) return;
      setTokens(res.tokens);
    } else if (slice === 'learning') {
      const res = await apiFetch<{ days: LearningDayItem[] }>('/api/learning', { signal }).catch(() => ({
        days: [],
      }));
      if (gen !== accountGenerationRef.current) return;
      setLearningDays(res.days);
      setUnreadLearningCount(res.days.filter((d) => d.progress?.read !== true).length);
    } else if (slice === 'news') {
      const res = await apiFetch<{ items: NewsArticleItem[] }>('/api/news', { signal }).catch(() => ({
        items: [],
      }));
      if (gen !== accountGenerationRef.current) return;
      setNewsItems(res.items);
    }
    if (gen === accountGenerationRef.current) {
      loadedSlicesRef.current.add(slice);
    }
  }, []);

  const ensureSliceLoaded = useCallback(
    async (slice: LazySliceId) => {
      if (loadedSlicesRef.current.has(slice)) return;
      loadedSlicesRef.current.add(slice);
      try {
        await refreshSlice(slice);
      } catch {
        loadedSlicesRef.current.delete(slice);
      }
    },
    [refreshSlice]
  );

  const readbackAiChannel = useCallback((opts?: AiChannelReadbackOptions): Promise<AiStatusRefreshResult> => {
    const guard = aiChannelGuardRef.current;
    const accountAtStart = currentAiAccount();
    if (opts?.expectedSession && !guard.isSessionCurrent(accountAtStart, opts.expectedSession)) {
      return Promise.resolve({ outcome: 'stale', channel: aiChannelRef.current });
    }
    const existing = guard.getInFlightReadback(!opts?.background);
    if (existing && opts?.background) return existing;
    if (existing) {
      return existing.then((joined) => {
        if (opts?.expectedSession && !guard.isSessionCurrent(currentAiAccount(), opts.expectedSession)) {
          return { outcome: 'stale' as const, channel: aiChannelRef.current };
        }
        return joined.outcome === 'applied' && joined.channel.online && joined.channel.localVerified ? joined : startRequest(opts);
      });
    }
    return startRequest(opts);
    function startRequest(requestOpts?: AiChannelReadbackOptions): Promise<AiStatusRefreshResult> {
      const request = (async (): Promise<AiStatusRefreshResult> => {
        const ticket = guard.beginRequest(currentAiAccount());
        const signal = accountAbortRef.current.signal;
        const isTicketLive = () => {
          const account = currentAiAccount();
          return aiChannelGuardRef.current.isSessionCurrent(account, ticket) && guard.isRequestCurrent(account, ticket);
        };
        try {
          const aiRes = await apiFetch<{ source?: AiChannelSource; configured?: boolean; online: boolean; localVerified?: boolean; deploymentMode?: AiChannelDeploymentMode; localBridgeAllowed?: boolean; localCliAllowed?: boolean; agentDisplayName?: string; catalog?: { defaultModel?: string; models?: ModelCatalogItem[] }; connectedAgent?: ConnectedAgentInfo | null }>('/api/ai/models', { signal });
          if (!isTicketLive()) {
            return { outcome: 'stale', channel: aiChannelRef.current, ticket };
          }
          const prev = aiChannelRef.current;
          const nextChannel = mergeAssistantChannelSnapshot(prev, {
            source: aiRes.source,
            configured: aiRes.configured !== undefined ? Boolean(aiRes.configured) : Boolean(aiRes.online),
            online: Boolean(aiRes.online),
            localVerified: aiRes.localVerified !== undefined ? Boolean(aiRes.localVerified) : prev.localVerified,
            deploymentMode: aiRes.deploymentMode,
            localBridgeAllowed: aiRes.localBridgeAllowed !== undefined ? Boolean(aiRes.localBridgeAllowed) : prev.localBridgeAllowed,
            localCliAllowed: aiRes.localCliAllowed !== undefined ? Boolean(aiRes.localCliAllowed) : prev.localCliAllowed,
            agentDisplayName: aiRes.agentDisplayName,
            unconfirmed: false,
          });
          commitAiChannel(nextChannel);
          if (!requestOpts?.background) clearAiReceipt();
          setConnectedAgent(aiRes.connectedAgent ?? null);
          setModels(aiRes.catalog?.models ?? []);
          setDefaultModel(aiRes.catalog?.defaultModel ?? '');
          return { outcome: 'applied', channel: nextChannel, ticket };
        } catch (err) {
          if (!isTicketLive()) {
            return { outcome: 'stale', channel: aiChannelRef.current, ticket };
          }
          const nextChannel =
            requestOpts?.markUnconfirmedOnFailure === false
              ? aiChannelRef.current
              : resolveReadbackFailureSnapshot(aiChannelRef.current, requestOpts?.affectedSource ?? 'active');
          if (!isTicketLive()) {
            return { outcome: 'stale', channel: aiChannelRef.current, ticket };
          }
          if (nextChannel !== aiChannelRef.current) commitAiChannel(nextChannel);
          if (!requestOpts?.background) clearAiReceipt();
          if (requestOpts?.rethrow) throw err;
          return { outcome: 'failed', channel: nextChannel, error: err, ticket };
        }
      })();
      guard.trackInFlightReadback(request, requestOpts?.background === true);
      return request.finally(() => guard.clearInFlightReadback(request));
    }
  }, [clearAiReceipt, commitAiChannel, currentAiAccount]);

  const refreshAiStatus = useCallback(
    async (opts?: { rethrow?: boolean }): Promise<AiStatusRefreshResult> =>
      readbackAiChannel({ affectedSource: 'active', rethrow: opts?.rethrow }),
    [readbackAiChannel]
  );

  // Low-frequency (20_000ms / 20s) self-healing poll while the right-sidebar channel is offline,
  // unverified, or pending confirmation. Hidden tabs pause; visibility/focus checks once immediately.
  const assistantChannelNeedsPoll = shouldPollAssistantChannel(aiChannel);
  useEffect(() => {
    if (!actor || !assistantChannelNeedsPoll) return;
    let disposed = false;
    let pollTimer: number | null = null;
    let pollInFlight = false;
    const stopPoll = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
    const pollOnce = () => {
      if (disposed || pollInFlight || document.hidden) return;
      pollInFlight = true;
      void readbackAiChannel({ affectedSource: 'active', markUnconfirmedOnFailure: false, background: true }).finally(() => {
        pollInFlight = false;
      });
    };
    const startPoll = () => {
      if (disposed || pollTimer !== null || document.hidden) return;
      pollTimer = window.setInterval(pollOnce, ASSISTANT_CHANNEL_POLL_INTERVAL_MS);
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        stopPoll();
        return;
      }
      pollOnce();
      startPoll();
    };
    const onWindowFocus = () => {
      if (!document.hidden) pollOnce();
    };
    startPoll();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onWindowFocus);
    return () => {
      disposed = true;
      stopPoll();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onWindowFocus);
    };
  }, [actor, assistantChannelNeedsPoll, readbackAiChannel]);

  const refreshAll = useCallback(async () => {
    const gen = accountGenerationRef.current;
    const signal = accountAbortRef.current.signal;
    const aiTicket = beginAiStatusRequest();
    const today = todayYmdLocal();
    const from = addDaysYmdLocal(today, -15);
    const to = addDaysYmdLocal(today, 45);

    const boot = await apiFetch<BootstrapResponse>(
      `/api/bootstrap?today=${today}&from=${from}&to=${to}`,
      { signal }
    ).catch(() => null);

    if (!boot || gen !== accountGenerationRef.current) {
      if (gen === accountGenerationRef.current) setPendingSyncNotice(false);
      return;
    }

    setProjects(boot.projects ?? []);
    setTasks(boot.tasks ?? []);
    setEvents(boot.events ?? []);
    setInbox(boot.inbox ?? []);
    setSettings(boot.settings ?? {});
    setVoiceStatus(parseVoiceStatusFromSettings(boot.settings));
    setPendingCaptureCount(Number(boot.pendingCaptureCount ?? 0));
    setHealthMeta(boot.healthMeta ?? null);
    if (isAiStatusRequestCurrent(aiTicket)) {
      const nextAiChannel: AssistantChannelSnapshot = {
        source: boot.aiStatus?.source ?? (boot.aiStatus?.online ? 'remote' : 'none'),
        configured: Boolean(boot.aiStatus?.configured ?? boot.aiStatus?.online),
        online: Boolean(boot.aiStatus?.online),
        localVerified: Boolean(boot.aiStatus?.localVerified),
        deploymentMode: boot.aiStatus?.deploymentMode ?? 'cloud-relay',
        localBridgeAllowed: Boolean(boot.aiStatus?.localBridgeAllowed),
        localCliAllowed: Boolean(boot.aiStatus?.localCliAllowed),
        agentDisplayName: boot.aiStatus?.agentDisplayName || '个人 Agent',
        unconfirmed: false,
      };
      commitAiChannel(nextAiChannel);
      setConnectedAgent(boot.aiStatus?.connectedAgent ?? null);
      setModels(boot.aiStatus?.catalog?.models ?? []);
      setDefaultModel(boot.aiStatus?.catalog?.defaultModel ?? '');
    }
    setUnreadLearningCount(Number(boot.unreadLearningCount ?? 0));
    setRecentChangeCount(Number(boot.recentChangeCount ?? 0));

    if (!loadedSlicesRef.current.has('changes')) {
      setChanges(boot.latestActiveChange ? [boot.latestActiveChange] : []);
    }

    const lazySlices: LazySliceId[] = ['notes', 'learning', 'news', 'tokens', 'changes'];
    const loadedLazy = lazySlices.filter((s) => loadedSlicesRef.current.has(s));
    if (loadedLazy.length > 0) {
      await Promise.all(loadedLazy.map((s) => refreshSlice(s).catch(() => {})));
    }
    if (gen === accountGenerationRef.current) setPendingSyncNotice(false);
  }, [beginAiStatusRequest, commitAiChannel, isAiStatusRequestCurrent, refreshSlice]);

  const updateVoiceStatus = useCallback((next: VoiceSttPublicView) => {
    setVoiceStatus(next);
    setSettings((prev) => ({ ...prev, voice_stt: next }));
  }, []);

  const navigateToVoiceSettings = useCallback(() => {
    setActiveView('settings');
    window.setTimeout(() => {
      const el = document.getElementById('voice-stt-settings');
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 120);
  }, [setActiveView]);

  const navigateToAgentSettings = useCallback(
    (section: 'local' | 'external' = 'local') => {
      setActiveView('settings');
      window.setTimeout(() => {
        const id = section === 'local' ? 'settings-local-agent' : 'settings-external-agent';
        const el =
          document.getElementById(id) ??
          document.getElementById('settings-external-agent');
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
    },
    [setActiveView]
  );

  const refreshPendingCaptureCount = useCallback(async (opts?: { rethrow?: boolean }) => {
    const gen = accountGenerationRef.current;
    const signal = accountAbortRef.current.signal;
    try {
      const res = await apiFetch<{ pendingCount?: number }>('/api/captures?status=pending&limit=1', {
        signal,
      });
      if (gen !== accountGenerationRef.current) return;
      setPendingCaptureCount(Number(res.pendingCount ?? 0));
    } catch (err) {
      if (opts?.rethrow && gen === accountGenerationRef.current) throw err;
      // ignore transient failure
    }
  }, []);

  const dismissEodReadyNotice = useCallback(() => {
    setEodReadyNotice(null);
  }, []);

  const clearPrivateState = useCallback(() => {
    setProjects([]);
    setTasks([]);
    setEvents([]);
    setNotes([]);
    setInbox([]);
    setChanges([]);
    setLearningDays([]);
    setNewsItems([]);
    setTokens([]);
    setUnreadLearningCount(0);
    setRecentChangeCount(0);
    setPendingCaptureCount(0);
    setPendingSyncNotice(false);
    setEodReadyNotice(null);
    setVoiceStatus(DEFAULT_VOICE_STATUS);
    setQuoteChip(null);
    setLastQuoteSourceMeta({});
    quoteContextGenerationRef.current += 1;
    setQuoteContextGeneration(quoteContextGenerationRef.current);
    setAssistantDraftPrefill('');
    setAssistantAutoSend('');
    setFocusedEntity(null);
    setHighlightedId(null);
    setReviewLocateTarget(null);
    setFocusLocateTarget(null);
    setAssistantFocusRound(null);
    setSelectedProjectId(null);
    setAssistantScopeMode('global');
    setPreservedAssistantProjectId(null);
    setGlobalModal(null);
    setToasts([]);
    loadedSlicesRef.current.clear();
    dirtyWhileEditingRef.current.clear();
    setConnectedAgent(null);
    aiChannelGuardRef.current.resetAccount();
    aiChannelRef.current = DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT;
    setAiChannel(DEFAULT_ASSISTANT_CHANNEL_SNAPSHOT);
    aiReceiptRef.current = null;
    setAiReceipt(null);
    setAiConfigVersion((v) => v + 1);
    setModels([]);
    setDefaultModel('');
    setSettings({});
    setHealthMeta(null);
    setViewSubLabel('');
    setActiveView('today');
  }, [setActiveView]);

  useEffect(() => {
    actorUserIdRef.current = actor?.userId ?? null;
  }, [actor?.userId]);

  const switchAccountIdentity = useCallback(() => {
    accountGenerationRef.current += 1;
    setAccountGeneration(accountGenerationRef.current);
    accountAbortRef.current.abort();
    accountAbortRef.current = new AbortController();
    activeBulkRef.current = null;
    mutationCoordinatorRef.current?.reset();
    if (makeCoordinatorRef.current) {
      mutationCoordinatorRef.current = makeCoordinatorRef.current();
    }
    dirtyWhileEditingRef.current.clear();
    clearPrivateState();
  }, [clearPrivateState]);

  const refreshActor = useCallback(async (opts?: { rethrow?: boolean }) => {
    const gen = accountGenerationRef.current;
    const signal = accountAbortRef.current.signal;
    try {
      const me = await apiFetch<{
        actor: CurrentActor;
        csrfToken?: string;
        edition?: 'personal' | 'enterprise';
        features?: WorkbenchFeatures;
        capabilities?: ActorCapabilities;
      }>('/api/auth/me', { signal });
      if (gen !== accountGenerationRef.current) return;
      const prevUid = actorUserIdRef.current;
      const switchedAccount = Boolean(prevUid && me.actor?.userId && prevUid !== me.actor.userId);
      if (switchedAccount) {
        switchAccountIdentity();
      }
      setCsrfToken(me.csrfToken);
      setEdition(me.edition ?? 'personal');
      if (me.features) setFeatures(me.features);
      if (me.capabilities) setCapabilities(me.capabilities);
      actorUserIdRef.current = me.actor?.userId ?? null;
      setActor(me.actor);
      if (switchedAccount) {
        void refreshAll();
      }
    } catch (err) {
      if (opts?.rethrow && gen === accountGenerationRef.current) throw err;
      // keep current actor on transient failure
    }
  }, [refreshAll, switchAccountIdentity]);

  const refreshAuthMode = useCallback(async (opts?: { rethrow?: boolean }) => {
    try {
      const mode = await apiFetch<{
        edition?: 'personal' | 'enterprise';
        standaloneDesktop?: boolean;
        standaloneLockEnabled?: boolean;
      }>('/api/auth/mode');
      if (mode.edition) setEdition(mode.edition);
      if (mode.standaloneDesktop !== undefined) {
        setStandaloneDesktop(Boolean(mode.standaloneDesktop));
      }
      if (mode.standaloneLockEnabled !== undefined) {
        setStandaloneLockEnabled(Boolean(mode.standaloneLockEnabled));
      }
    } catch (err) {
      if (opts?.rethrow) throw err;
    }
  }, []);

  const applyStandaloneLockState = useCallback((next: { enabled: boolean; configured: boolean }) => {
    setStandaloneLockEnabled(next.enabled);
    setStandaloneLockIssue(null);
    setSettings((prev) => ({ ...prev, standalone_lock: { enabled: next.enabled, configured: next.configured } }));
  }, []);

  // Refresh actor on window focus so cross-tab/cookie account switches immediately close modals & clear private state.
  useEffect(() => {
    if (!actor?.userId) return;
    const onFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshActor();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [actor?.userId, refreshActor]);

  // Boot session check (+ automatic standalone sidecar handshake)
  useEffect(() => {
    let active = true;
    (async () => {
      let standaloneModeActive = false;
      let standaloneLocked = false;
      let hasStandaloneSecret = false;
      let isStandaloneShell = false;
      let bootDesktopMode = 'web';

      // 1. In standalone desktop mode, install the local handshake header BEFORE any API call.
      try {
        const desktopInfo = await getDesktopModeInfo();
        bootDesktopMode = desktopInfo.mode;
        if (desktopInfo.mode === 'standalone-sidecar') {
          isStandaloneShell = true;
          standaloneModeActive = true;
          setStandaloneMode(true);
          if (active) setStandaloneDesktop(true);
          if (desktopInfo.handshakeSecret) {
            hasStandaloneSecret = true;
            setStandaloneHandshake(desktopInfo.handshakeSecret, desktopInfo.standaloneUrl);
          }
        }
      } catch {
        // browser mode / IPC unavailable
      }

      const bootGen = accountGenerationRef.current;
      const bootSignal = accountAbortRef.current.signal;

      if (bootDesktopMode === 'cloud-thin') {
        const persisted = await loadWidgetConnectionAsync({ useCredentialStore: true });
        if (!active) return;
        if (!persisted.serverUrl || !persisted.token || persisted.conflict) { setPairingRequired(true); setBooting(false); return; }
      }
      // 1b. First-use / recovery gate must run before any login or standalone auto-provision request.
      try {
        const status = await apiFetch<BootstrapStatusResponse>('/api/auth/bootstrap-status', { signal: bootSignal });
        if (!active || bootGen !== accountGenerationRef.current) return;
        if (resolveBootstrapEntry(status) !== 'login') { setActor(null); setBootstrapGate(status); setBooting(false); return; }
        setBootstrapGate(null);
      } catch { /* Offline/legacy server: fall through to the existing login flow. */ }

      // 2. Standalone desktop only: probe public auth mode + install local wb_session cookie.
      // Normal browsers call /api/auth/me directly and only probe /api/auth/mode when unauthenticated.
      if (isStandaloneShell) {
        try {
          const mode = await apiFetch<{
            edition?: 'personal' | 'enterprise';
            standaloneDesktop?: boolean;
            standaloneLockEnabled?: boolean;
          }>('/api/auth/mode');
          if (!active) return;
          if (mode.edition) setEdition(mode.edition);
          if (mode.standaloneDesktop !== undefined) {
            standaloneModeActive = Boolean(mode.standaloneDesktop);
            setStandaloneDesktop(standaloneModeActive);
          }
          standaloneLocked = Boolean(mode.standaloneLockEnabled);
          setStandaloneLockEnabled(standaloneLocked);
        } catch {
          // ignore mode probe failure
        }

        // 2b. Probe standalone bootstrap even when locked so corrupt/conflict codes route to recovery.
        if (standaloneModeActive && hasStandaloneSecret) {
          try {
            const bootTarget = buildStandaloneTargetUrl('/api/auth/standalone-bootstrap');
            if (!bootTarget) throw new Error('missing_standalone_origin');
            const bootRes = await apiFetch<{ csrfToken?: string }>(bootTarget, {
              method: 'POST',
            });
            if (active) {
              if (bootRes.csrfToken) setCsrfToken(bootRes.csrfToken);
              setStandaloneLockIssue(null);
            }
          } catch (bootErr) {
            if (active) {
              const resolved = resolveStandaloneBootLockState(
                { standaloneDesktop: standaloneModeActive, standaloneLockEnabled: standaloneLocked },
                bootErr
              );
              standaloneLocked = resolved.locked;
              setStandaloneLockEnabled(resolved.locked);
              setStandaloneLockIssue(resolved.issue);
            }
          }
        }
      }

      try {
        const me = await apiFetch<{
          actor: CurrentActor;
          csrfToken?: string;
          edition?: 'personal' | 'enterprise';
          features?: WorkbenchFeatures;
          capabilities?: ActorCapabilities;
        }>('/api/auth/me', { signal: bootSignal });
        if (!active || bootGen !== accountGenerationRef.current) return;
        setCsrfToken(me.csrfToken);
        setEdition(me.edition ?? 'personal');
        if (me.features) setFeatures(me.features);
        setCapabilities(me.capabilities ?? DEFAULT_CAPABILITIES);
        actorUserIdRef.current = me.actor?.userId ?? null;
        setActor(me.actor);
        await refreshAll();
      } catch {
        // Not logged in yet -> stay on login page, but learn server edition + standalone flags for LoginView
        if (active) setActor(null);
        try {
          const mode = await apiFetch<{
            edition?: 'personal' | 'enterprise';
            standaloneDesktop?: boolean;
            standaloneLockEnabled?: boolean;
          }>('/api/auth/mode');
          if (active) {
            if (mode.edition) setEdition(mode.edition);
            if (mode.standaloneDesktop !== undefined) {
              setStandaloneDesktop(Boolean(mode.standaloneDesktop));
            }
            if (mode.standaloneLockEnabled !== undefined) {
              setStandaloneLockEnabled(Boolean(mode.standaloneLockEnabled));
            }
          }
        } catch {
          // ignore edition probe failure
        }
      } finally {
        if (active) setBooting(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [refreshAll]);

  // Lazy-load heavy slices on demand when switching views
  useEffect(() => {
    if (!actor) return;
    if (activeView === 'notes') {
      void ensureSliceLoaded('notes');
    } else if (activeView === 'learning') {
      void ensureSliceLoaded('learning');
    } else if (activeView === 'news') {
      void ensureSliceLoaded('news');
    } else if (activeView === 'settings') {
      void ensureSliceLoaded('tokens');
    } else if (activeView === 'review') {
      void ensureSliceLoaded('notes');
    }
  }, [actor, activeView, ensureSliceLoaded]);

  // Task 2.2: useSseSync with 25s ping, 55s watchdog, 1.5/3/5s single-flight reconnect, and unified coordinator.
  useEffect(() => {
    if (!actor) return;
    let disposed = false;
    let activeEs: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    const SILENCE_WATCHDOG_MS = 55_000;

    const clearTimers = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const resetWatchdog = () => {
      if (watchdogTimer) clearTimeout(watchdogTimer);
      watchdogTimer = setTimeout(() => {
        if (disposed) return;
        setSseStatus('offline');
        if (activeEs) {
          try { activeEs.close(); } catch { /* ignore */ }
          activeEs = null;
        }
        scheduleReconnect();
      }, SILENCE_WATCHDOG_MS);
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer) return;
      const delay = nextRecoveryDelayMs(reconnectAttempt);
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!disposed) connect();
      }, delay);
    };

    let hasConnectedOnce = false;
    const onConnected = () => {
      const isReconnect = hasConnectedOnce;
      hasConnectedOnce = true;
      reconnectAttempt = 0;
      setSseStatus('connected');
      resetWatchdog();
      const reconnectEffects = resolveSseConnectEffects(isReconnect);
      if (reconnectEffects.refreshAiChannel) {
        void readbackAiChannel({ affectedSource: 'active', background: true });
      }
      // Notify AI job subscribers only on reconnect so cold start doesn't duplicate /api/ai/jobs/active.
      if (reconnectEffects.notifyJobRecovery) {
        for (const listener of aiJobListenersRef.current) {
          try { listener('sse.reconnected', {}); } catch { /* ignore */ }
        }
      }
    };
    const onPing = () => {
      resetWatchdog();
    };
    const onMutation = (evt: MessageEvent) => {
      resetWatchdog();
      let parsed: {
        entityType?: string;
        entityId?: string;
        actionName?: string;
        batchId?: string;
        clientMutationId?: string;
        actorId?: string;
        settingKey?: string;
      } = {};
      try {
        parsed = JSON.parse(evt.data) as typeof parsed;
      } catch {
        // ignore
      }

      // Deduplicate strictly by random UUID clientMutationId.
      const isSelfEcho =
        typeof parsed.clientMutationId === 'string' &&
        mutationCoordinatorRef.current?.consumeClientMutation(parsed.clientMutationId);
      if (isSelfEcho) return;

      const loadedSlices = new Set<RefreshSliceKey>();
      for (const sl of loadedSlicesRef.current) loadedSlices.add(sl as RefreshSliceKey);
      if (activeViewRef.current === 'notes') loadedSlices.add('notes');

      const derivedSettingKey =
        typeof parsed.settingKey === 'string'
          ? parsed.settingKey
          : parsed.actionName === 'user.settings.update' && typeof parsed.entityId === 'string'
            ? (() => {
                const sep = parsed.entityId!.indexOf(':');
                return sep >= 0 && sep < parsed.entityId!.length - 1
                  ? parsed.entityId!.slice(sep + 1)
                  : undefined;
              })()
            : undefined;
      if (parsed.actionName === 'ai.channel_status') {
        void readbackAiChannel({ affectedSource: 'active', background: true });
        return;
      }

      const slices = new Set<RefreshSliceKey>();
      if (parsed.actionName) {
        for (const sl of classifyActionSlices(parsed.actionName, {
          loadedSlices,
          hasBatchReceipt: Boolean(parsed.batchId),
          involvesCapture: parsed.entityType === 'capture' || parsed.actionName.startsWith('capture.'),
          settingKey: derivedSettingKey,
        })) {
          slices.add(sl);
        }
      }
      if (parsed.entityType === 'inbox' || parsed.actionName?.startsWith('inbox.')) {
        slices.add('inbox');
      }
      if (slices.size === 0) {
        const t = parsed.entityType;
        if (t === 'project') slices.add('projects');
        else if (t === 'task') { slices.add('tasks'); slices.add('events'); }
        else if (t === 'event') slices.add('events');
        else if (t === 'note' && loadedSlices.has('notes')) slices.add('notes');
        else if (t === 'capture') slices.add('pendingCount');
        else if (t === 'settings') slices.add('settings');
        else {
          void refreshAll();
          return;
        }
        if (loadedSlices.has('changes') || Boolean(parsed.batchId)) slices.add('changes');
      }

      if (isUserCurrentlyEditing(reviewEditRef.current)) {
        for (const sl of slices) dirtyWhileEditingRef.current.add(sl);
        setPendingSyncNotice(true);
        return;
      }

      const sseRefreshGen = accountGenerationRef.current;
      void mutationCoordinatorRef.current?.refresh(slices).then((results) => {
        if (sseRefreshGen !== accountGenerationRef.current) return;
        if (results.some((r) => !r.ok)) {
          showToast('收到更新事件但部分数据刷新失败，请稍后刷新核对', 'error');
        }
      });
    };

    const connect = () => {
      if (disposed) return;
      setSseStatus('connecting');
      const streamUrl = resolveApiTargetUrl('/api/stream');
      if (!streamUrl) {
        setSseStatus('offline');
        return;
      }
      const es = new EventSource(streamUrl, { withCredentials: true });
      activeEs = es;
      resetWatchdog();

    const shouldNotifyDesktop = (kind: 'meeting' | 'morning'): boolean => {
      const raw = settingsRef.current.desktop_notifications;
      const prefs =
        raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (prefs.enabled === false) return false;
      if (kind === 'morning') return true;
      return prefs.meetingBefore10m !== false;
    };

    const onPatrolEodReady = (evt: MessageEvent) => {
      let parsed: { summaryZh?: string } = {};
      try {
        parsed = JSON.parse(evt.data) as { summaryZh?: string };
      } catch {
        // ignore
      }
      const msg = parsed.summaryZh || '下班前结转总结草稿已就绪，可点击「下班总结」查看';
      setEodReadyNotice({ visible: true, message: msg });
      showToast(msg);
      // The desktop EOD reminder is centralized in App.tsx so it can check
      // whether the summary is already open/committed and avoid duplicate toasts.
    };
    const onPatrolMorningReady = (evt: MessageEvent) => {
      let parsed: { summaryZh?: string } = {};
      try {
        parsed = JSON.parse(evt.data) as { summaryZh?: string };
      } catch {
        // ignore
      }
      const msg = parsed.summaryZh || '早间巡检已生成今日建议';
      showToast(msg);
      void refreshSlice('inbox');
      if (shouldNotifyDesktop('morning')) {
        void sendDesktopNotification('早间巡检已就绪', msg);
      }
    };
    const onCalendarReminder = (evt: MessageEvent) => {
      let msg = '即将有日程开始';
      try {
        const parsed = JSON.parse(evt.data) as {
          summaryZh?: string;
          title?: string;
          startTime?: string;
          minutesBefore?: number;
        };
        msg =
          parsed.summaryZh ||
          (parsed.title
            ? `${parsed.minutesBefore ?? 10} 分钟后开始：${parsed.title}`
            : msg);
      } catch {
        // keep default
      }
      showToast(msg);
      if (shouldNotifyDesktop('meeting')) {
        void sendDesktopNotification('日程即将开始', msg);
      }
    };

    const onAiChannelStatus = (evt: MessageEvent) => {
      resetWatchdog();
      let parsed: { type?: unknown; online?: unknown } = {};
      try {
        parsed = JSON.parse(evt.data) as typeof parsed;
      } catch {
        return;
      }
      if (!isAiChannelStatusEvent(parsed)) return;
      void readbackAiChannel({ affectedSource: 'active', background: true });
    };

    const makeAiJobListener = (eventName: string) => (evt: MessageEvent) => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(evt.data) as Record<string, unknown>;
      } catch {
        return;
      }
      for (const listener of aiJobListenersRef.current) {
        try {
          listener(eventName, data);
        } catch {
          // ignore subscriber errors
        }
      }
    };
    const aiJobEvents = [
      'ai.job_progress',
      'ai.job_done',
      'ai.job_failed',
      'ai.job_cancelled',
      'ai.job.progress',
      'ai.job.completed',
      'ai.job.failed',
      'ai.job.cancelled',
    ];
    const aiJobHandlers = aiJobEvents.map((name) => {
      const fn = makeAiJobListener(name);
      es.addEventListener(name, fn);
      return { name, fn };
    });

      es.addEventListener('connected', onConnected);
      es.addEventListener('ping', onPing);
      es.addEventListener('mutation', onMutation);
      es.addEventListener('ai.channel_status', onAiChannelStatus);
      es.addEventListener('patrol.eod_ready', onPatrolEodReady);
      es.addEventListener('patrol.morning_ready', onPatrolMorningReady);
      es.addEventListener('calendar.reminder', onCalendarReminder);
      es.onerror = () => {
        if (disposed) return;
        setSseStatus('offline');
        try { es.close(); } catch { /* ignore */ }
        if (activeEs === es) activeEs = null;
        scheduleReconnect();
      };
    };

    connect();

    return () => {
      disposed = true;
      clearTimers();
      if (activeEs) {
        activeEs.close();
        activeEs = null;
      }
    };
  }, [actor, readbackAiChannel, refreshAll, refreshSlice, showToast]);

  const makeCoordinator = useCallback(
    () =>
      createMutationRefreshCoordinator({
        getGeneration: () => accountGenerationRef.current,
        refreshSlice: async (slice: RefreshSliceKey) => {
          if (slice === 'me') {
            await refreshActor({ rethrow: true });
          } else if (slice === 'pendingCount') {
            await refreshPendingCaptureCount({ rethrow: true });
          } else if (slice === 'aiStatus') {
            await refreshAiStatus({ rethrow: true });
          } else {
            await refreshSlice(slice as SliceId);
          }
        },
      }),
    [refreshActor, refreshAiStatus, refreshPendingCaptureCount, refreshSlice]
  );

  makeCoordinatorRef.current = makeCoordinator;
  if (!mutationCoordinatorRef.current) {
    mutationCoordinatorRef.current = makeCoordinator();
  }

  const getAccountSession = useCallback(
    () => ({ generation: accountGenerationRef.current, userId: actorUserIdRef.current }),
    []
  );

  const applyAiSnapshot = useCallback(
    (
      snap: AssistantChannelSnapshotPatch & {
        connectedAgent?: ConnectedAgentInfo | null;
        catalog?: { defaultModel?: string; models?: ModelCatalogItem[] };
      },
      expected?: AiChannelRequestTicket | AiChannelSession
    ): boolean => {
      if (expected) {
        const account = currentAiAccount();
        if (!aiChannelGuardRef.current.isSessionCurrent(account, expected)) return false;
        if (
          'requestOrder' in expected &&
          !aiChannelGuardRef.current.isRequestCurrent(account, expected)
        ) {
          return false;
        }
      }
      const nextChannel = mergeAssistantChannelSnapshot(aiChannelRef.current, snap);
      commitAiChannel(nextChannel);
      if (snap.connectedAgent !== undefined) setConnectedAgent(snap.connectedAgent ?? null);
      if (snap.catalog?.models !== undefined) setModels(snap.catalog.models ?? []);
      if (snap.catalog?.defaultModel !== undefined) setDefaultModel(snap.catalog.defaultModel ?? '');
      return true;
    },
    [commitAiChannel, currentAiAccount]
  );

  const applyPendingSync = useCallback(async () => {
    const dirty = [...dirtyWhileEditingRef.current];
    dirtyWhileEditingRef.current.clear();
    if (dirty.length > 0) {
      const results = await mutationCoordinatorRef.current!.refresh(dirty);
      const failed = results.filter((r) => !r.ok);
      if (failed.length > 0) {
        setPendingSyncNotice(true);
        showToast('部分数据刷新失败，已保留旧内容，请稍后重试', 'error');
        return;
      }
      setPendingSyncNotice(false);
    } else {
      await refreshAll();
    }
    showToast('已刷新至最新数据');
  }, [refreshAll, showToast]);

  const beginBulkRefresh = useCallback(() => {
    const coordinator = mutationCoordinatorRef.current!;
    const handle = {
      coordinator,
      generation: accountGenerationRef.current,
      userId: actorUserIdRef.current,
    };
    activeBulkRef.current = handle;
    coordinator.beginBulk();
    return handle;
  }, []);

  const flushBulkRefresh = useCallback(async (handle?: { coordinator: ReturnType<typeof createMutationRefreshCoordinator>; generation: number; userId: string | null }) => {
    const target = handle ?? activeBulkRef.current;
    if (!target) return;
    if (activeBulkRef.current === target) activeBulkRef.current = null;
    const results = await target.coordinator.flushBulk();
    if (target.generation !== accountGenerationRef.current || (target.userId ?? null) !== (actorUserIdRef.current ?? null)) {
      return;
    }
    const failed = results.filter((r) => !r.ok);
    if (failed.length > 0) {
      showToast('部分数据刷新失败，已保留旧内容，请稍后重试', 'error');
    }
  }, [showToast]);

  const refreshSlicesCoordinated = useCallback(
    async (slices: RefreshSliceKey[]) => {
      const results = await mutationCoordinatorRef.current!.refresh(slices);
      const failed = results.filter((r) => !r.ok);
      if (failed.length > 0) {
        showToast('部分数据刷新失败，已保留旧内容，请稍后重试', 'error');
      }
    },
    [showToast]
  );

  const runAction = useCallback(
    async <T = Record<string, unknown>>(
      actionName: string,
      payload: Record<string, unknown>,
      options?: { baseVersion?: number; toastMessage?: string; silent?: boolean; involvesCapture?: boolean }
    ) => {
      const batchCoordinator = mutationCoordinatorRef.current!;
      const runGen = accountGenerationRef.current;
      try {
        const clientMutationId = generateClientMutationId();
        batchCoordinator.trackClientMutation(clientMutationId);
        const res = await executeAction<T>(actionName, payload, {
          baseVersion: options?.baseVersion,
          clientMutationId,
        });
        if (runGen !== accountGenerationRef.current) {
          throw new ApiError(409, 'account_changed', '账号已切换，旧操作结果已丢弃');
        }

        const loadedSlices = new Set<RefreshSliceKey>();
        for (const s of loadedSlicesRef.current) {
          loadedSlices.add(s as RefreshSliceKey);
        }
        if (activeViewRef.current === 'notes') loadedSlices.add('notes');

        const targetSlices = classifyActionSlices(actionName, {
          loadedSlices,
          hasBatchReceipt: Boolean(res.batchId),
          involvesCapture:
            Boolean(options?.involvesCapture) ||
            actionName.startsWith('capture.') ||
            Boolean(payload.captureId) ||
            payload.sourceType === 'capture',
          settingKey: typeof payload.key === 'string' ? payload.key : undefined,
        });

        if (batchCoordinator.isBulkActive) {
          batchCoordinator.collectBulk(targetSlices);
        } else if (targetSlices.length > 0) {
          const results = await batchCoordinator.refresh(targetSlices);
          const failed = results.filter((r) => !r.ok);
          if (failed.length > 0 && runGen === accountGenerationRef.current) {
            showToast('操作已完成，但部分数据刷新失败，请稍后刷新核对', 'error');
          }
        }

        if (runGen !== accountGenerationRef.current) {
          throw new ApiError(409, 'account_changed', '账号已切换，旧操作结果已丢弃');
        }
        if (!options?.silent && options?.toastMessage) {
          showToast(options.toastMessage);
        }
        return res;
      } catch (err) {
        const status = (err as { status?: number })?.status;
        const uncertain = status === undefined || status >= 500 || status === 408;
        if (uncertain && runGen === accountGenerationRef.current && batchCoordinator.isBulkActive) {
          const loadedSlices = new Set<RefreshSliceKey>();
          for (const s of loadedSlicesRef.current) loadedSlices.add(s as RefreshSliceKey);
          batchCoordinator.collectBulk(
            classifyActionSlices(actionName, {
              loadedSlices,
              hasBatchReceipt: true,
              involvesCapture:
                Boolean(options?.involvesCapture) ||
                actionName.startsWith('capture.') ||
                Boolean(payload.captureId) ||
                payload.sourceType === 'capture',
              settingKey: typeof payload.key === 'string' ? payload.key : undefined,
            })
          );
        }
        const msg = err instanceof Error ? err.message : '操作失败';
        if (!(options?.silent && actionName.startsWith('inbox.'))) showToast(msg, 'error');
        throw err;
      }
    },
    [refreshActor, refreshAiStatus, refreshPendingCaptureCount, refreshSlice, showToast]
  );

  const login = useCallback(
    async (username: string, password: string) => {
      setLogoutError(null);
      const res = await apiFetch<{ user: CurrentActor; csrfToken: string }>('/api/auth/login', {
        method: 'POST',
        body: { username, password },
      });
      switchAccountIdentity();
      const loginGen = accountGenerationRef.current;
      const loginSignal = accountAbortRef.current.signal;
      setCsrfToken(res.csrfToken);
      const me = await apiFetch<{
        actor: CurrentActor;
        csrfToken?: string;
        edition?: 'personal' | 'enterprise';
        features?: WorkbenchFeatures;
        capabilities?: ActorCapabilities;
      }>('/api/auth/me', { signal: loginSignal });
      if (loginGen !== accountGenerationRef.current) return;
      setCsrfToken(me.csrfToken ?? res.csrfToken);
      setEdition(me.edition ?? 'personal');
      if (me.features) setFeatures(me.features);
      setCapabilities(me.capabilities ?? DEFAULT_CAPABILITIES);
      actorUserIdRef.current = me.actor?.userId ?? null;
      setActor(me.actor);
      if (window.location.pathname === '/login') {
        window.history.replaceState(null, '', '/');
      }
      await refreshAll();
    },
    [clearPrivateState, makeCoordinator, refreshAll]
  );

  const dismissBootstrapGate = useCallback(() => setBootstrapGate(null), []);
  const completeBootstrap = useCallback(async (res: { csrfToken?: string }) => {
    switchAccountIdentity();
    const gen = accountGenerationRef.current;
    const signal = accountAbortRef.current.signal;
    if (res.csrfToken) setCsrfToken(res.csrfToken);
    const me = await apiFetch<{ actor: CurrentActor; csrfToken?: string; edition?: 'personal' | 'enterprise'; features?: WorkbenchFeatures; capabilities?: ActorCapabilities }>('/api/auth/me', { signal });
    if (gen !== accountGenerationRef.current) return;
    setCsrfToken(me.csrfToken ?? res.csrfToken);
    setEdition(me.edition ?? 'personal');
    if (me.features) setFeatures(me.features);
    setCapabilities(me.capabilities ?? DEFAULT_CAPABILITIES);
    actorUserIdRef.current = me.actor?.userId ?? null;
    setActor(me.actor);
    setBootstrapGate(null);
    if (typeof window !== 'undefined' && window.location.pathname === '/login') window.history.replaceState(null, '', '/');
    await refreshAll();
  }, [refreshAll, switchAccountIdentity]);

  const logout = useCallback(async () => {
    // Capture current CSRF header before bumping generation & clearing state.
    let logoutFailed = false;
    const logoutPromise = apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {
      logoutFailed = true;
    });
    switchAccountIdentity();
    setCsrfToken('');
    actorUserIdRef.current = null;
    setActor(null);
    setCapabilities(DEFAULT_CAPABILITIES);
    try {
      localStorage.setItem('wb_auth_logout_ts', String(Date.now()));
    } catch {
      // ignore storage errors
    }
    await logoutPromise;
    if (logoutFailed) {
      const msg = '退出请求未完全同步至服务器，请确认网络或刷新页面';
      setLogoutError(msg);
      showToast(msg, 'error');
    } else {
      setLogoutError(null);
    }
    window.history.replaceState(null, '', '/login');
  }, [clearPrivateState, makeCoordinator, showToast]);

  const locateEntity = useCallback(
    (entityType: string, entityId = '', projectId?: string | null) => {
      const targetId = (entityId ?? '').trim();
      const docReviewKey = targetId.split('|').find((part) => part.startsWith('review:')) ?? targetId;
      const isReview =
        entityType === 'review' ||
        (entityType === 'document' && parseReviewLocateTarget(docReviewKey).mode !== null);
      const focusTaskId = entityType === 'focus' ? resolveFocusLocateTaskId(targetId) : null;
      const preserveDesktopScope = typeof window === 'undefined' || window.innerWidth > 1000;

      if (entityType === 'project') {
        setActiveView('projects');
        if (targetId) setSelectedProjectId(targetId);
      } else if (entityType === 'task') {
        setActiveView('tasks');
      } else if (entityType === 'note') {
        setActiveView('notes');
      } else if (entityType === 'event') {
        setActiveView('calendar');
      } else if (isReview) {
        preserveAssistantProjectRef.current = preserveDesktopScope;
        setActiveView('review');
        setReviewLocateTarget({ ...parseReviewLocateTarget(docReviewKey), nonce: ++locateNonceRef.current });
      } else if (entityType === 'focus') {
        preserveAssistantProjectRef.current = preserveDesktopScope;
        setActiveView('today');
        setFocusLocateTarget({ taskId: focusTaskId, nonce: ++locateNonceRef.current });
      } else if (entityType === 'document' && projectId) {
        setActiveView('projects');
        setSelectedProjectId(projectId);
      }

      // On narrow drawer viewports (<= 1000px), auto-collapse assistant drawer after locating!
      if (typeof window !== 'undefined' && window.innerWidth <= 1000) {
        setAssistantOpen(false);
      }

      if (isReview) {
        setHighlightedId(null);
      } else {
        const hl = entityType === 'focus' ? focusTaskId : targetId || null;
        setHighlightedId(hl);
        if (typeof window !== 'undefined' && hl) {
          if (entityType !== 'focus') {
            window.setTimeout(() => {
              const el = document.querySelector(`[data-entity-id="${CSS.escape(hl)}"]`);
              el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 80);
          }
          window.setTimeout(() => {
            setHighlightedId((prev) => (prev === hl ? null : prev));
          }, 2400);
        }
      }
    },
    [setActiveView]
  );

  const stageTemplateEntries = useMemo(
    () => resolveStageTemplateEntries(settings.stage_templates),
    [settings.stage_templates]
  );
  const projectTypes = useMemo(
    () => stageTemplateEntries.map((entry) => entry.name),
    [stageTemplateEntries]
  );
  const getStagesForType = useCallback(
    (type: string) => stagesOfProjectType(type, settings.stage_templates),
    [settings.stage_templates]
  );

  const value = useMemo<WorkbenchContextValue>(
    () => ({
      booting,
      logoutError,
      clearLogoutError,
      edition,
      standaloneDesktop,
      standaloneLockEnabled,
      standaloneLockIssue,
      setStandaloneLockIssue,
      applyStandaloneLockState,
      refreshAuthMode,
      bootstrapGate,
      dismissBootstrapGate,
      completeBootstrap,
      pairingRequired,
      features,
      actor,
      capabilities,
      activeView,
      setActiveView,
      viewSubLabel,
      setViewSubLabel,
      selectedProjectId,
      setSelectedProjectId,
      assistantScopeMode,
      setAssistantScopeMode,
      preservedAssistantProjectId,
      clearPreservedAssistantProject,
      focusedEntity,
      setFocusedEntity,
      calendarRange,
      setCalendarRange,
      assistantOpen,
      setAssistantOpen,
      mobileSidebarOpen,
      setMobileSidebarOpen,
      reviewEditMode,
      setReviewEditMode,
      quoteChip,
      quoteContextGeneration,
      invalidateQuoteContext,
      isQuoteSourceCurrent,
      applyQuoteChip,
      clearQuoteChip,
      recordQuoteSourceMeta,
      releaseQuoteSourceMeta,
      assistantDraftPrefill,
      setAssistantDraftPrefill,
      assistantFocusRound,
      setAssistantFocusRound,
      globalModal,
      setGlobalModal,
      assistantAutoSend,
      setAssistantAutoSend,
      highlightedId,
      reviewLocateTarget,
      consumeReviewLocateTarget,
      focusLocateTarget,
      locateEntity,
      subscribeAiJobEvent,
      projects,
      tasks,
      events,
      notes,
      inbox,
      changes,
      learningDays,
      unreadLearningCount,
      pendingCaptureCount,
      recentChangeCount,
      newsItems,
      patchNewsItem,
      settings,
      voiceStatus,
      updateVoiceStatus,
      navigateToVoiceSettings,
      navigateToAgentSettings,
      refreshPendingCaptureCount,
      eodReadyNotice,
      dismissEodReadyNotice,
      stageTemplateEntries,
      projectTypes,
      getStagesForType,
      tokens,
      channelOnline,
      aiChannel,
      aiConnection,
      aiConfigVersion,
      connectedAgent,
      healthMeta,
      models,
      defaultModel,
      sseStatus,
      pendingSyncNotice,
      applyPendingSync,
      refreshAll,
      refreshActor,
      refreshAiStatus,
      readbackAiChannel,
      commitAiReceipt,
      clearAiReceipt,
      accountGeneration,
      getAccountSession,
      getAiChannelSnapshot,
      getAiChannelSession,
      isAiChannelSessionCurrent,
      markAiConfigChanged,
      beginAiStatusRequest,
      isAiStatusRequestCurrent,
      applyAiSnapshot,
      refreshSlice,
      ensureSliceLoaded,
      beginBulkRefresh,
      flushBulkRefresh,
      refreshSlicesCoordinated,
      runAction,
      login,
      logout,
      showToast,
      toasts,
    }),
    [
      booting,
      logoutError,
      clearLogoutError,
      edition,
      standaloneDesktop,
      standaloneLockEnabled,
      standaloneLockIssue,
      applyStandaloneLockState,
      refreshAuthMode,
      bootstrapGate,
      dismissBootstrapGate,
      completeBootstrap,
      pairingRequired,
      features,
      actor,
      capabilities,
      activeView,
      setActiveView,
      viewSubLabel,
      setViewSubLabel,
      selectedProjectId,
      setSelectedProjectId,
      assistantScopeMode,
      preservedAssistantProjectId,
      clearPreservedAssistantProject,
      focusedEntity,
      calendarRange,
      assistantOpen,
      mobileSidebarOpen,
      reviewEditMode,
      quoteChip,
      quoteContextGeneration,
      invalidateQuoteContext,
      isQuoteSourceCurrent,
      applyQuoteChip,
      clearQuoteChip,
      recordQuoteSourceMeta,
      releaseQuoteSourceMeta,
      assistantDraftPrefill,
      assistantFocusRound,
      globalModal,
      assistantAutoSend,
      highlightedId,
      reviewLocateTarget,
      consumeReviewLocateTarget,
      focusLocateTarget,
      locateEntity,
      subscribeAiJobEvent,
      projects,
      tasks,
      events,
      notes,
      inbox,
      changes,
      learningDays,
      unreadLearningCount,
      pendingCaptureCount,
      recentChangeCount,
      newsItems,
      patchNewsItem,
      settings,
      voiceStatus,
      updateVoiceStatus,
      navigateToVoiceSettings,
      navigateToAgentSettings,
      refreshPendingCaptureCount,
      eodReadyNotice,
      dismissEodReadyNotice,
      stageTemplateEntries,
      projectTypes,
      getStagesForType,
      tokens,
      channelOnline,
      aiChannel,
      aiConnection,
      aiConfigVersion,
      connectedAgent,
      healthMeta,
      models,
      defaultModel,
      sseStatus,
      pendingSyncNotice,
      applyPendingSync,
      refreshAll,
      refreshActor,
      refreshAiStatus,
      readbackAiChannel,
      commitAiReceipt,
      clearAiReceipt,
      accountGeneration,
      getAccountSession,
      getAiChannelSnapshot,
      getAiChannelSession,
      isAiChannelSessionCurrent,
      markAiConfigChanged,
      beginAiStatusRequest,
      isAiStatusRequestCurrent,
      applyAiSnapshot,
      refreshSlice,
      ensureSliceLoaded,
      beginBulkRefresh,
      flushBulkRefresh,
      refreshSlicesCoordinated,
      runAction,
      login,
      logout,
      showToast,
      toasts,
    ]
  );

  return <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>;
}

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) throw new Error('useWorkbench must be used inside WorkbenchProvider');
  return ctx;
}

export function useWorkbenchOptional(): WorkbenchContextValue | null {
  return useContext(WorkbenchContext);
}
