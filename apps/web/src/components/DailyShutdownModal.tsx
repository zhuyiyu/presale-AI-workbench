import React, { useCallback, useEffect, useRef, useState } from 'react';
import { normalizePatrolPrefs, timeToMinutesShared } from '@workbench/shared';
import { apiFetch, todayYmdLocal } from '../lib/api';
import { useWorkbench } from '../store/useWorkbenchStore';

export type ShutdownDecisionAction =
  | 'defer_tomorrow'
  | 'to_waiting'
  | 'keep_today'
  | 'complete'
  | 'drop';

export type ShutdownPlanSource = 'agent' | 'rule';

interface ShutdownUnfinishedItem {
  id: string;
  projectId: string | null;
  projectName: string;
  title: string;
  status: string;
  priority: string;
  dueDate: string;
  waitingFor?: string;
  followUpDate?: string;
  scheduledDate?: string;
  pinnedTop3Date?: string;
  version: number;
  recommendedAction?: ShutdownDecisionAction;
  recommendedReason?: string;
  recommendedWaitingFor?: string;
  recommendedFollowUpDate?: string;
  postponeImpact?: {
    hasRisks: boolean;
    riskLevel: string;
    summaryZh: string;
  };
}

interface ShutdownCompletedItem {
  taskId: string;
  id?: string;
  title: string;
  projectId?: string | null;
  projectName: string;
  completedAt?: string;
}

interface ShutdownNoteItem {
  id: string;
  projectId?: string | null;
  projectName: string;
  category: string;
  content: string;
  createdAt?: string;
}

interface ShutdownTaskSummary {
  id: string;
  taskId?: string;
  projectId: string | null;
  projectName: string;
  title: string;
  status: string;
  priority: string;
  dueDate: string;
  waitingFor?: string;
  followUpDate?: string;
  scheduledDate?: string;
  scheduledStart?: string;
  scheduledEnd?: string;
  pinnedTop3Date?: string;
  version?: number;
}

interface ShutdownTomorrowTask {
  taskId?: string;
  id: string;
  projectId: string | null;
  projectName: string;
  title: string;
  status: string;
  priority: string;
  dueDate: string;
  waitingFor?: string;
  followUpDate?: string;
  scheduledDate?: string;
  scheduledStart?: string;
  scheduledEnd?: string;
  pinnedTop3Date?: string;
  version?: number;
}

interface ShutdownPreviewResponse {
  ok: true;
  date: string;
  tomorrowDate: string;
  planSource?: ShutdownPlanSource;
  unfinishedTasks: ShutdownUnfinishedItem[];
  completedTodayCount: number;
  completedToday?: ShutdownCompletedItem[];
  notesToday?: ShutdownNoteItem[];
  waitingTasks?: ShutdownTaskSummary[];
  tomorrowTasks?: ShutdownTomorrowTask[];
  tomorrowFocusFixedIds?: string[];
  tomorrowFocusHiddenCount?: number;
  tomorrowTop3: Array<{
    taskId: string;
    title: string;
    priority: string;
    projectName: string;
    dueDate: string;
  }>;
}

interface CommitReceipt {
  batchId: string | null;
  date: string;
  counts: {
    defer_tomorrow: number;
    to_waiting: number;
    keep_today: number;
    complete: number;
    drop: number;
    tomorrowTop3: number;
  };
}

const VALID_ACTIONS = new Set<ShutdownDecisionAction>([
  'defer_tomorrow',
  'to_waiting',
  'keep_today',
  'complete',
  'drop',
]);

export const SHUTDOWN_ACTION_LABELS: Record<ShutdownDecisionAction, string> = {
  defer_tomorrow: '顺延明日',
  to_waiting: '转为等待',
  keep_today: '保持今日',
  complete: '标为完成',
  drop: '放弃',
};

export const SHUTDOWN_COMMITTED_KEY_PREFIX = 'wb_eod_committed_';
export const SHUTDOWN_DISMISSED_KEY_PREFIX = 'wb_eod_dismissed_';

function normalizeAction(raw?: string): ShutdownDecisionAction {
  if (raw && VALID_ACTIONS.has(raw as ShutdownDecisionAction)) {
    return raw as ShutdownDecisionAction;
  }
  return 'defer_tomorrow';
}

function readLocal(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage?.getItem(key) ?? null : null;
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* ignore storage errors */
  }
}

function readSession(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage?.getItem(key) ?? null : null;
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    /* ignore storage errors */
  }
}

export function markShutdownCommitted(userId: string | null | undefined, date: string): void {
  if (!userId) return;
  writeLocal(`${SHUTDOWN_COMMITTED_KEY_PREFIX}${userId}`, date);
}

export function clearShutdownCommitted(userId: string | null | undefined): void {
  if (!userId) return;
  writeLocal(`${SHUTDOWN_COMMITTED_KEY_PREFIX}${userId}`, null);
}

export function isShutdownCommitted(userId: string | null | undefined, date: string): boolean {
  if (!userId) return false;
  return readLocal(`${SHUTDOWN_COMMITTED_KEY_PREFIX}${userId}`) === date;
}

export function markShutdownDismissed(userId: string | null | undefined, date: string): void {
  if (!userId) return;
  writeSession(`${SHUTDOWN_DISMISSED_KEY_PREFIX}${userId}`, date);
}

export function isShutdownDismissed(userId: string | null | undefined, date: string): boolean {
  if (!userId) return false;
  return readSession(`${SHUTDOWN_DISMISSED_KEY_PREFIX}${userId}`) === date;
}

export interface AutoOpenShutdownInput {
  loggedIn: boolean;
  booting: boolean;
  patrolPrefsRaw: unknown;
  nowMinutes: number;
  committedToday: boolean;
  dismissedThisSession: boolean;
  modalOpen: boolean;
}

export function shouldAutoOpenShutdown(input: AutoOpenShutdownInput): {
  pastEodTime: boolean;
  shouldOpen: boolean;
  eodTime: string;
} {
  const rawObj =
    input.patrolPrefsRaw && typeof input.patrolPrefsRaw === 'object'
      ? (input.patrolPrefsRaw as Record<string, unknown>)
      : null;
  const prefs = normalizePatrolPrefs(input.patrolPrefsRaw);
  const hasExplicitEodTime =
    typeof rawObj?.eodTime === 'string' && /^\d{2}:\d{2}$/.test(rawObj.eodTime.trim());
  const eodTime = hasExplicitEodTime ? (rawObj!.eodTime as string).trim() : '17:30';
  const parsedMinutes = timeToMinutesShared(eodTime);
  const eodMinutes = typeof parsedMinutes === 'number' && Number.isFinite(parsedMinutes) ? parsedMinutes : 17 * 60 + 30;
  const pastEodTime =
    input.loggedIn && !input.booting && prefs.eodEnabled !== false && input.nowMinutes >= eodMinutes;
  const shouldOpen =
    pastEodTime &&
    !input.committedToday &&
    !input.dismissedThisSession &&
    !input.modalOpen;
  return { pastEodTime, shouldOpen, eodTime };
}

export interface ShutdownDesktopReminderInput {
  pastEodTime: boolean;
  committedToday: boolean;
  summaryOpen: boolean;
  alreadyNotified: boolean;
  notificationPrefsRaw: unknown;
}

/**
 * Unified off-work desktop reminder decision: only when EOD time is reached or
 * passed, today's summary is not committed and not already open, and the user
 * has not been notified yet in this window session. Respects the existing
 * desktop notification preferences (`enabled`, `eodReady`).
 */
export function shouldShowShutdownDesktopReminder(
  input: ShutdownDesktopReminderInput
): boolean {
  if (
    !input.pastEodTime ||
    input.committedToday ||
    input.summaryOpen ||
    input.alreadyNotified
  ) {
    return false;
  }
  const raw = input.notificationPrefsRaw;
  const prefs =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return prefs.enabled !== false && prefs.eodReady !== false;
}

export interface ShutdownDraft {
  preview: {
    date: string;
    tomorrowDate: string;
    unfinishedTasks: readonly (Pick<ShutdownUnfinishedItem, 'id' | 'title' | 'version'> &
      Partial<Pick<ShutdownUnfinishedItem, 'status' | 'dueDate' | 'waitingFor' | 'followUpDate' | 'recommendedAction'>>)[];
    tomorrowTasks?: readonly Pick<ShutdownTomorrowTask, 'id' | 'taskId' | 'status' | 'pinnedTop3Date'>[];
    tomorrowTop3: readonly { taskId: string }[];
    tomorrowFocusFixedIds?: readonly string[];
    tomorrowFocusHiddenCount?: number;
  };
  decisions: Record<string, ShutdownDecisionAction>;
  waitForDrafts: Record<string, string>;
  waitDateDrafts: Record<string, string>;
  selectedTop3: Record<string, boolean>;
}

export const DEFAULT_SHUTDOWN_SECTION_LIMIT = 10;
export type ShutdownSectionKey = 'done' | 'due' | 'waiting' | 'notes' | 'tomorrow';

export function isDueOrOverdueTask(
  task: Pick<ShutdownUnfinishedItem, 'dueDate'>,
  today: string
): boolean {
  const due = (task.dueDate ?? '').trim();
  return Boolean(due) && due <= today;
}

export interface TomorrowFocusSummary {
  remainingFixedIds: string[];
  selectedCandidateIds: string[];
  effectiveFocusIds: string[];
  hiddenFixedCount: number;
  effectiveFocusCount: number;
  availableSlots: number;
}

export function computeTomorrowFocusSummary(
  preview: {
    tomorrowDate: string;
    unfinishedTasks: readonly (Pick<ShutdownUnfinishedItem, 'id'> &
      Partial<Pick<ShutdownUnfinishedItem, 'recommendedAction'>>)[];
    tomorrowTasks?: readonly Pick<ShutdownTomorrowTask, 'id' | 'taskId' | 'status' | 'pinnedTop3Date'>[];
    tomorrowTop3: readonly { taskId: string }[];
    tomorrowFocusFixedIds?: readonly string[];
    tomorrowFocusHiddenCount?: number;
  },
  decisions: Record<string, ShutdownDecisionAction>,
  selectedTop3: Record<string, boolean>
): TomorrowFocusSummary {
  const tomorrow = preview.tomorrowDate;
  const unfinishedById = new Map(preview.unfinishedTasks.map((t) => [t.id, t]));
  const tomorrowStatusById = new Map<string, string>();
  const initialFixed = new Set<string>();

  for (const item of preview.tomorrowTasks ?? []) {
    const id = item.taskId || item.id;
    if (!id) continue;
    tomorrowStatusById.set(id, item.status);
    if (
      item.pinnedTop3Date === tomorrow &&
      item.status !== 'done' &&
      item.status !== 'cancelled'
    ) {
      initialFixed.add(id);
    }
  }
  for (const rawId of preview.tomorrowFocusFixedIds ?? []) {
    const id = rawId.trim();
    if (!id) continue;
    const status = tomorrowStatusById.get(id);
    if (status !== 'done' && status !== 'cancelled') {
      initialFixed.add(id);
    }
  }

  const remainingFixed = new Set<string>();
  for (const id of initialFixed) {
    const unfinished = unfinishedById.get(id);
    if (unfinished) {
      const act = normalizeAction(decisions[id] ?? unfinished.recommendedAction);
      if (act === 'complete' || act === 'drop' || act === 'to_waiting') {
        continue;
      }
    }
    remainingFixed.add(id);
  }

  const hiddenFixedCount = Math.max(0, preview.tomorrowFocusHiddenCount ?? 0);
  const availableSlots = Math.max(0, 3 - remainingFixed.size - hiddenFixedCount);

  const selectedCandidateIds: string[] = [];
  const seenCandidates = new Set<string>();
  for (const candidate of preview.tomorrowTop3) {
    const id = candidate.taskId;
    if (!id || !selectedTop3[id] || remainingFixed.has(id) || seenCandidates.has(id)) continue;
    const unfinished = unfinishedById.get(id);
    const act = unfinished
      ? normalizeAction(decisions[id] ?? unfinished.recommendedAction)
      : decisions[id];
    if (act === 'complete' || act === 'drop' || act === 'to_waiting') continue;
    const status = tomorrowStatusById.get(id);
    if (status === 'done' || status === 'cancelled') continue;
    if (selectedCandidateIds.length >= availableSlots) break;
    seenCandidates.add(id);
    selectedCandidateIds.push(id);
  }

  const effectiveFocusIds = [...remainingFixed, ...selectedCandidateIds];
  return {
    remainingFixedIds: [...remainingFixed],
    selectedCandidateIds,
    effectiveFocusIds,
    hiddenFixedCount,
    effectiveFocusCount: effectiveFocusIds.length + hiddenFixedCount,
    availableSlots,
  };
}

export async function commitShutdown(
  { preview, decisions, waitForDrafts, waitDateDrafts, selectedTop3 }: ShutdownDraft,
  runAction: (action: string, payload: Record<string, unknown>, options: { toastMessage: string }) => Promise<{ batchId?: string }>
): Promise<CommitReceipt> {
  const counts = {
    defer_tomorrow: 0,
    to_waiting: 0,
    keep_today: 0,
    complete: 0,
    drop: 0,
    tomorrowTop3: 0,
  };

  const actionableTasks = preview.unfinishedTasks.filter((t) => {
    if (t.dueDate === undefined && t.status === undefined && t.waitingFor === undefined && t.followUpDate === undefined) {
      return true;
    }
    return (
      isWaitingFollowUpTask(
        { status: t.status ?? 'todo', waitingFor: t.waitingFor, followUpDate: t.followUpDate },
        preview.date
      ) || isDueOrOverdueTask({ dueDate: t.dueDate ?? '' }, preview.date)
    );
  });

  const decisionItems = actionableTasks.map((t) => {
    const action = decisions[t.id] ?? 'defer_tomorrow';
    const waitingFor = (waitForDrafts[t.id] ?? '').trim();
    if (action === 'to_waiting' && !waitingFor) {
      throw new Error(`请为「${t.title}」填写等待对象后再提交`);
    }
    counts[action] += 1;
    return {
      taskId: t.id,
      action,
      baseVersion: t.version,
      ...(action === 'to_waiting'
        ? {
            waitingFor,
            followUpDate: (waitDateDrafts[t.id] ?? '').trim(),
          }
        : {}),
    };
  });

  const focusSummary = computeTomorrowFocusSummary(preview, decisions, selectedTop3);
  const tomorrowTop3Ids = focusSummary.selectedCandidateIds;
  counts.tomorrowTop3 = tomorrowTop3Ids.length;

  const res = await runAction(
    'shutdown.commit',
    {
      date: preview.date,
      tomorrowDate: preview.tomorrowDate,
      decisions: decisionItems,
      taskDispositions: [],
      progressNotes: [],
      tomorrowTop3Ids,
      tomorrowBlocks: [],
    },
    { toastMessage: '下班总结已确认，可随时撤销' }
  );
  return { batchId: res.batchId ?? null, date: preview.date, counts };
}

export function isWaitingFollowUpTask(
  task: Pick<ShutdownUnfinishedItem, 'status' | 'waitingFor' | 'followUpDate'>,
  today: string
): boolean {
  const waitingFor = (task.waitingFor ?? '').trim();
  const followUp = (task.followUpDate ?? '').trim();
  return task.status === 'waiting' || waitingFor !== '' || (followUp !== '' && followUp <= today);
}

export interface ShutdownDisplayTask {
  id: string;
  projectName: string;
  title: string;
  status: string;
  priority: string;
  dueDate: string;
  waitingFor?: string;
  followUpDate?: string;
  actionTask?: ShutdownUnfinishedItem;
}

export function partitionShutdownTasks(
  preview: Pick<ShutdownPreviewResponse, 'date' | 'unfinishedTasks' | 'waitingTasks'>
): { dueTasks: ShutdownUnfinishedItem[]; waitingTasks: ShutdownDisplayTask[] } {
  const waitingById = new Map<string, ShutdownDisplayTask>();
  for (const w of preview.waitingTasks ?? []) {
    waitingById.set(w.id, {
      id: w.id,
      projectName: w.projectName,
      title: w.title,
      status: w.status,
      priority: w.priority,
      dueDate: w.dueDate,
      waitingFor: w.waitingFor,
      followUpDate: w.followUpDate,
    });
  }
  const dueTasks: ShutdownUnfinishedItem[] = [];
  for (const t of preview.unfinishedTasks) {
    if (isWaitingFollowUpTask(t, preview.date)) {
      const existing = waitingById.get(t.id);
      waitingById.set(t.id, {
        id: t.id,
        projectName: t.projectName || existing?.projectName || '',
        title: t.title,
        status: existing?.status ?? t.status,
        priority: t.priority,
        dueDate: t.dueDate || existing?.dueDate || '',
        waitingFor: existing?.waitingFor || t.waitingFor,
        followUpDate: existing?.followUpDate || t.followUpDate,
        actionTask: t,
      });
    } else if (isDueOrOverdueTask(t, preview.date)) {
      dueTasks.push(t);
    }
  }
  return { dueTasks, waitingTasks: [...waitingById.values()] };
}

export interface TomorrowPreviewEntry {
  taskId: string;
  title: string;
  projectName: string;
  priority: string;
  dueDate: string;
  waitingFor?: string;
  followUpDate?: string;
  scheduledDate?: string;
  pinnedTop3Date?: string;
  sources: string[];
  isFocus: boolean;
}

interface TomorrowState {
  taskId: string;
  title: string;
  projectName: string;
  priority: string;
  status: string;
  dueDate: string;
  waitingFor: string;
  followUpDate: string;
  scheduledDate: string;
  pinnedTop3Date: string;
}

export function buildTomorrowPreview(
  preview: Pick<
    ShutdownPreviewResponse,
    'tomorrowDate' | 'unfinishedTasks' | 'tomorrowTasks' | 'tomorrowTop3' | 'tomorrowFocusFixedIds' | 'tomorrowFocusHiddenCount'
  >,
  decisions: Record<string, ShutdownDecisionAction>,
  waitForDrafts: Record<string, string>,
  waitDateDrafts: Record<string, string>,
  selectedTop3: Record<string, boolean>
): TomorrowPreviewEntry[] {
  const tomorrow = preview.tomorrowDate;
  const focusSummary = computeTomorrowFocusSummary(preview, decisions, selectedTop3);
  const remainingFixedSet = new Set(focusSummary.remainingFixedIds);
  const effectiveCandidateSet = new Set(focusSummary.selectedCandidateIds);
  const states = new Map<string, TomorrowState>();

  for (const item of preview.tomorrowTasks ?? []) {
    const id = item.taskId || item.id;
    if (!id) continue;
    states.set(id, {
      taskId: id,
      title: item.title,
      projectName: item.projectName,
      priority: item.priority,
      status: item.status,
      dueDate: item.dueDate ?? '',
      waitingFor: item.waitingFor ?? '',
      followUpDate: item.followUpDate ?? '',
      scheduledDate: item.scheduledDate ?? '',
      pinnedTop3Date: item.pinnedTop3Date ?? '',
    });
  }

  const unfinishedIds = new Set<string>();
  for (const t of preview.unfinishedTasks) {
    unfinishedIds.add(t.id);
    const base = states.get(t.id);
    const state: TomorrowState = {
      taskId: t.id,
      title: t.title,
      projectName: t.projectName,
      priority: t.priority,
      status: t.status,
      dueDate: t.dueDate ?? base?.dueDate ?? '',
      waitingFor: t.waitingFor ?? base?.waitingFor ?? '',
      followUpDate: t.followUpDate ?? base?.followUpDate ?? '',
      scheduledDate: t.scheduledDate ?? base?.scheduledDate ?? '',
      pinnedTop3Date: t.pinnedTop3Date || base?.pinnedTop3Date || (remainingFixedSet.has(t.id) ? tomorrow : ''),
    };
    const action = normalizeAction(decisions[t.id]);
    if (action === 'complete') {
      state.status = 'done';
      state.pinnedTop3Date = '';
    } else if (action === 'drop') {
      state.pinnedTop3Date = '';
      state.scheduledDate = '';
    } else if (action === 'defer_tomorrow') {
      state.dueDate = tomorrow;
      if (state.pinnedTop3Date !== tomorrow) {
        state.pinnedTop3Date = '';
      }
    } else if (action === 'to_waiting') {
      state.status = 'waiting';
      state.waitingFor = (waitForDrafts[t.id] ?? state.waitingFor ?? '').trim();
      state.followUpDate = (waitDateDrafts[t.id] ?? state.followUpDate ?? '').trim();
      state.pinnedTop3Date = '';
    }
    if (
      effectiveCandidateSet.has(t.id)
    ) {
      state.pinnedTop3Date = tomorrow;
    }
    states.set(t.id, state);
  }

  for (const candidate of preview.tomorrowTop3) {
    if (!effectiveCandidateSet.has(candidate.taskId)) continue;
    const existing = states.get(candidate.taskId);
    if (existing) {
      if (existing.status === 'done' || existing.status === 'cancelled') continue;
      existing.pinnedTop3Date = tomorrow;
      states.set(candidate.taskId, existing);
    } else {
      states.set(candidate.taskId, {
        taskId: candidate.taskId,
        title: candidate.title,
        projectName: candidate.projectName,
        priority: candidate.priority,
        status: 'todo',
        dueDate: candidate.dueDate ?? '',
        waitingFor: '',
        followUpDate: '',
        scheduledDate: '',
        pinnedTop3Date: tomorrow,
      });
    }
  }

  const entries: TomorrowPreviewEntry[] = [];
  for (const state of states.values()) {
    if (state.status === 'done' || state.status === 'cancelled') continue;
    const sources: string[] = [];
    const action = unfinishedIds.has(state.taskId) ? normalizeAction(decisions[state.taskId]) : undefined;
    if (action === 'defer_tomorrow') sources.push('顺延明日');
    if (action === 'to_waiting' && state.followUpDate === tomorrow) sources.push('等待跟进');
    if (state.dueDate === tomorrow) sources.push('到期');
    if (state.scheduledDate === tomorrow) sources.push('已排期');
    if (state.followUpDate === tomorrow) {
      sources.push(state.status === 'waiting' ? '等待跟进' : '跟进');
    }
    if (state.pinnedTop3Date === tomorrow) sources.push('重点');
    const uniqueSources = [...new Set(sources)];
    if (uniqueSources.length === 0) continue;
    entries.push({
      taskId: state.taskId,
      title: state.title,
      projectName: state.projectName,
      priority: state.priority,
      dueDate: state.dueDate,
      ...(state.waitingFor ? { waitingFor: state.waitingFor } : {}),
      ...(state.followUpDate ? { followUpDate: state.followUpDate } : {}),
      ...(state.scheduledDate ? { scheduledDate: state.scheduledDate } : {}),
      ...(state.pinnedTop3Date ? { pinnedTop3Date: state.pinnedTop3Date } : {}),
      sources: uniqueSources,
      isFocus: state.pinnedTop3Date === tomorrow,
    });
  }
  return entries;
}

interface DailyShutdownModalProps {
  onClose: () => void;
  onCommitted?: (date: string) => void;
}

export function DailyShutdownModal({ onClose, onCommitted }: DailyShutdownModalProps) {
  const { runAction, dismissEodReadyNotice, showToast, getAccountSession } = useWorkbench();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [preview, setPreview] = useState<ShutdownPreviewResponse | null>(null);
  const [receipt, setReceipt] = useState<CommitReceipt | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [decisions, setDecisions] = useState<Record<string, ShutdownDecisionAction>>({});
  const [waitForDrafts, setWaitForDrafts] = useState<Record<string, string>>({});
  const [waitDateDrafts, setWaitDateDrafts] = useState<Record<string, string>>({});
  const [selectedTop3, setSelectedTop3] = useState<Record<string, boolean>>({});
  const [expandedSections, setExpandedSections] = useState<Partial<Record<ShutdownSectionKey, boolean>>>({});

  const mountSessionRef = useRef(getAccountSession());
  const mountedRef = useRef(true);
  const committingRef = useRef(false);
  const undoingRef = useRef(false);
  const isActionBusy = committing || undoing;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrentSession = useCallback(() => {
    if (!mountedRef.current) return false;
    const cur = getAccountSession();
    const start = mountSessionRef.current;
    return cur.generation === start.generation && cur.userId === start.userId;
  }, [getAccountSession]);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    const today = todayYmdLocal();
    try {
      const res = await apiFetch<ShutdownPreviewResponse>(
        `/api/shutdown/preview?date=${encodeURIComponent(today)}`
      );
      if (!isCurrentSession()) return;
      setPreview(res);

      const initDecisions: Record<string, ShutdownDecisionAction> = {};
      const initWaitFor: Record<string, string> = {};
      const initWaitDate: Record<string, string> = {};
      for (const t of res.unfinishedTasks) {
        initDecisions[t.id] = normalizeAction(t.recommendedAction);
        initWaitFor[t.id] = t.recommendedWaitingFor ?? t.waitingFor ?? '';
        initWaitDate[t.id] = t.recommendedFollowUpDate ?? t.followUpDate ?? res.tomorrowDate;
      }
      setDecisions(initDecisions);
      setWaitForDrafts(initWaitFor);
      setWaitDateDrafts(initWaitDate);

      const initTop3: Record<string, boolean> = {};
      const seedTop3: Record<string, boolean> = {};
      for (const item of res.tomorrowTop3) {
        seedTop3[item.taskId] = true;
      }
      const initFocus = computeTomorrowFocusSummary(res, initDecisions, seedTop3);
      for (const id of initFocus.selectedCandidateIds) {
        initTop3[id] = true;
      }
      setSelectedTop3(initTop3);
      setExpandedSections({});
    } catch (err) {
      if (!isCurrentSession()) return;
      const msg = err instanceof Error ? err.message : '加载下班总结失败，请稍后重试';
      setLoadError(msg);
      showToast(msg, 'error');
    } finally {
      if (isCurrentSession()) setLoading(false);
    }
  }, [isCurrentSession, showToast]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || isActionBusy) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActionBusy, onClose]);

  const handleToggleTop3 = (taskId: string, checked: boolean) => {
    if (isActionBusy || !preview) return;
    setSelectedTop3((prev) => {
      if (checked) {
        const current = computeTomorrowFocusSummary(preview, decisions, prev);
        if (!current.effectiveFocusIds.includes(taskId) && current.effectiveFocusCount >= 3) {
          showToast('明日重点最多 3 项（含已有重点）', 'warning');
          return prev;
        }
      }
      return { ...prev, [taskId]: checked };
    });
  };

  const handleCommit = async () => {
    if (!preview || committingRef.current || undoingRef.current) return;
    if (!isCurrentSession()) return;

    committingRef.current = true;
    setCommitting(true);
    setActionError(null);

    try {
      const result = await commitShutdown(
        { preview, decisions, waitForDrafts, waitDateDrafts, selectedTop3 },
        runAction
      );
      if (!isCurrentSession()) return;

      const userId = getAccountSession().userId;
      markShutdownCommitted(userId, preview.date);
      dismissEodReadyNotice();
      onCommitted?.(preview.date);
      setReceipt(result);
    } catch (err) {
      if (isCurrentSession()) {
        const msg = err instanceof Error ? err.message : '提交下班总结失败，请重试';
        setActionError(msg);
      }
    } finally {
      committingRef.current = false;
      if (isCurrentSession()) setCommitting(false);
    }
  };

  const handleUndoCommit = async () => {
    if (!receipt?.batchId || undoingRef.current || committingRef.current) return;
    if (!isCurrentSession()) return;
    undoingRef.current = true;
    setUndoing(true);
    setActionError(null);
    try {
      await runAction(
        'inbox.undo',
        { batchId: receipt.batchId },
        { toastMessage: '已撤销本次下班总结' }
      );
      if (!isCurrentSession()) return;
      clearShutdownCommitted(getAccountSession().userId);
      setReceipt(null);
      await loadPreview();
    } catch (err) {
      if (isCurrentSession()) {
        setActionError(err instanceof Error ? err.message : '撤销本次总结失败，请重试');
      }
    } finally {
      undoingRef.current = false;
      if (isCurrentSession()) setUndoing(false);
    }
  };

  const planSource: ShutdownPlanSource = preview?.planSource === 'agent' ? 'agent' : 'rule';
  return (
    <DailyShutdownModalView
      loading={loading}
      loadError={loadError}
      preview={preview}
      receipt={receipt}
      actionError={actionError}
      committing={committing}
      undoing={undoing}
      decisions={decisions}
      waitForDrafts={waitForDrafts}
      waitDateDrafts={waitDateDrafts}
      selectedTop3={selectedTop3}
      expandedSections={expandedSections}
      onClose={onClose}
      onReload={() => void loadPreview()}
      onCommit={() => void handleCommit()}
      onUndo={() => void handleUndoCommit()}
      onDecisionChange={(taskId, next) => {
        setActionError(null);
        setDecisions((prev) => ({ ...prev, [taskId]: next }));
        if (next === 'complete' || next === 'drop' || next === 'to_waiting') {
          setSelectedTop3((prev) => (prev[taskId] ? { ...prev, [taskId]: false } : prev));
        }
      }}
      onWaitForChange={(taskId, value) => {
        setActionError(null);
        setWaitForDrafts((prev) => ({ ...prev, [taskId]: value }));
      }}
      onWaitDateChange={(taskId, value) => {
        setWaitDateDrafts((prev) => ({ ...prev, [taskId]: value }));
      }}
      onToggleTop3={handleToggleTop3}
      onToggleSection={(section) =>
        setExpandedSections((prev) => ({ ...prev, [section]: !prev[section] }))
      }
    />
  );
}

export interface DailyShutdownModalViewProps {
  loading: boolean;
  loadError: string | null;
  preview: ShutdownPreviewResponse | null;
  receipt: CommitReceipt | null;
  actionError: string | null;
  committing: boolean;
  undoing: boolean;
  decisions: Record<string, ShutdownDecisionAction>;
  waitForDrafts: Record<string, string>;
  waitDateDrafts: Record<string, string>;
  selectedTop3: Record<string, boolean>;
  expandedSections?: Partial<Record<ShutdownSectionKey, boolean>>;
  sectionLimit?: number;
  onClose: () => void;
  onReload: () => void;
  onCommit: () => void;
  onUndo: () => void;
  onDecisionChange: (taskId: string, next: ShutdownDecisionAction) => void;
  onWaitForChange: (taskId: string, value: string) => void;
  onWaitDateChange: (taskId: string, value: string) => void;
  onToggleTop3: (taskId: string, checked: boolean) => void;
  onToggleSection?: (section: ShutdownSectionKey) => void;
}

export function DailyShutdownModalView({
  loading,
  loadError,
  preview,
  receipt,
  actionError,
  committing,
  undoing,
  decisions,
  waitForDrafts,
  waitDateDrafts,
  selectedTop3,
  expandedSections = {},
  sectionLimit = DEFAULT_SHUTDOWN_SECTION_LIMIT,
  onClose,
  onReload,
  onCommit,
  onUndo,
  onDecisionChange,
  onWaitForChange,
  onWaitDateChange,
  onToggleTop3,
  onToggleSection,
}: DailyShutdownModalViewProps) {
  const isActionBusy = committing || undoing;
  const planSource: ShutdownPlanSource = preview?.planSource === 'agent' ? 'agent' : 'rule';
  const planBannerText =
    planSource === 'agent' ? 'AI 助手已为你选好方案' : '助手离线，已按规则预选方案';

  const completedItems = preview?.completedToday ?? [];
  const noteItems = preview?.notesToday ?? [];
  const grouped = preview
    ? partitionShutdownTasks(preview)
    : { dueTasks: [] as ShutdownUnfinishedItem[], waitingTasks: [] as ShutdownDisplayTask[] };
  const focusSummary = preview
    ? computeTomorrowFocusSummary(preview, decisions, selectedTop3)
    : {
        remainingFixedIds: [] as string[],
        selectedCandidateIds: [] as string[],
        effectiveFocusIds: [] as string[],
        hiddenFixedCount: 0,
        effectiveFocusCount: 0,
        availableSlots: 3,
      };
  const remainingFixedSet = new Set(focusSummary.remainingFixedIds);
  const activeCandidateSet = new Set(focusSummary.selectedCandidateIds);
  const tomorrowPlan = preview
    ? buildTomorrowPreview(preview, decisions, waitForDrafts, waitDateDrafts, selectedTop3)
    : [];
  const top3CandidateIds = new Set(preview?.tomorrowTop3.map((item) => item.taskId) ?? []);
  const standaloneCandidates = (preview?.tomorrowTop3 ?? []).filter((item) => {
    if (remainingFixedSet.has(item.taskId)) return false;
    const action = decisions[item.taskId];
    if (action === 'complete' || action === 'drop' || action === 'to_waiting') return false;
    return !tomorrowPlan.some((entry) => entry.taskId === item.taskId);
  });

  const sliceSection = <T,>(section: ShutdownSectionKey, items: readonly T[]) => {
    const expanded = Boolean(expandedSections[section]);
    const hasMore = items.length > sectionLimit;
    const visible = expanded || !hasMore ? items : items.slice(0, sectionLimit);
    return { visible, expanded, hasMore, total: items.length };
  };

  const doneSlice = sliceSection('done', completedItems);
  const dueSlice = sliceSection('due', grouped.dueTasks);
  const waitingSlice = sliceSection('waiting', grouped.waitingTasks);
  const notesSlice = sliceSection('notes', noteItems);
  const tomorrowSlice = sliceSection('tomorrow', tomorrowPlan);

  const renderExpandButton = (
    section: ShutdownSectionKey,
    slice: { expanded: boolean; hasMore: boolean; total: number; visible: readonly unknown[] }
  ) => {
    if (!slice.hasMore) return null;
    return (
      <button
        type="button"
        className="btn btn-sm v31-shutdown-expand-btn"
        data-action={`shutdown-expand-${section}`}
        aria-expanded={slice.expanded}
        disabled={isActionBusy}
        onClick={() => onToggleSection?.(section)}
      >
        {slice.expanded
          ? `收起（共 ${slice.total} 项）`
          : `展开全部（已显示 ${slice.visible.length} / 共 ${slice.total} 项）`}
      </button>
    );
  };

  const receiptParts: string[] = [];
  if (receipt) {
    if (receipt.counts.defer_tomorrow > 0) receiptParts.push(`顺延明日 ${receipt.counts.defer_tomorrow} 项`);
    if (receipt.counts.to_waiting > 0) receiptParts.push(`转为等待 ${receipt.counts.to_waiting} 项`);
    if (receipt.counts.complete > 0) receiptParts.push(`标为完成 ${receipt.counts.complete} 项`);
    if (receipt.counts.keep_today > 0) receiptParts.push(`保持今日 ${receipt.counts.keep_today} 项`);
    if (receipt.counts.drop > 0) receiptParts.push(`放弃 ${receipt.counts.drop} 项`);
    if (receipt.counts.tomorrowTop3 > 0) receiptParts.push(`明日重点 ${receipt.counts.tomorrowTop3} 项`);
  }

  const renderCheckIcon = () => (
    <svg
      className="v31-eod-check-icon"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
    </svg>
  );

  const getPriorityBadgeClass = (priority: string) => {
    const p = (priority || '').trim().toUpperCase();
    if (p === 'P0' || p === '高' || p === '紧急') return 'badge badge-danger';
    if (p === 'P1' || p === '中') return 'badge badge-info';
    return 'badge badge-muted';
  };

  const renderTaskControls = (t: ShutdownUnfinishedItem, currentAction: ShutdownDecisionAction) => (
    <div className="toolbar-group v31-shutdown-row-controls">
      <select
        className={`select select-sm v31-shutdown-action-select is-${currentAction}`}
        aria-label={`处置 ${t.title}`}
        value={currentAction}
        disabled={isActionBusy}
        onChange={(e) => onDecisionChange(t.id, normalizeAction(e.target.value))}
      >
        <option value="defer_tomorrow">顺延明日</option>
        <option value="to_waiting">转为等待</option>
        <option value="keep_today">保持今日</option>
        <option value="complete">标为完成</option>
        <option value="drop">放弃</option>
      </select>
    </div>
  );

  const renderTaskExtras = (t: ShutdownUnfinishedItem, currentAction: ShutdownDecisionAction) => (
    <>
      {currentAction === 'to_waiting' ? (
        <div className="eod-wait-inline" data-form="eod-wait-form">
          <input
            type="text"
            className="input input-sm eod-wait-input"
            value={waitForDrafts[t.id] ?? ''}
            onChange={(e) => onWaitForChange(t.id, e.target.value)}
            placeholder="等待对象（如：客户张工）"
            aria-label={`等待对象：${t.title}`}
            disabled={isActionBusy}
          />
          <input
            type="date"
            className="input input-sm eod-wait-date"
            value={waitDateDrafts[t.id] ?? ''}
            onChange={(e) => onWaitDateChange(t.id, e.target.value)}
            aria-label={`预计跟进日期：${t.title}`}
            disabled={isActionBusy}
          />
        </div>
      ) : null}
      {currentAction === 'defer_tomorrow' && t.postponeImpact?.hasRisks ? (
        <div
          className={`v31-impact-hint${t.postponeImpact.riskLevel === 'high' ? ' is-high' : ''}`}
        >
          {t.postponeImpact.summaryZh}
        </div>
      ) : null}
    </>
  );

  const renderUnfinishedRow = (t: ShutdownUnfinishedItem, group: 'due' | 'waiting') => {
    const currentAction = normalizeAction(decisions[t.id] ?? t.recommendedAction);
    const waitingForShown =
      currentAction === 'to_waiting' ? waitForDrafts[t.id] ?? '' : t.waitingFor ?? '';
    const followUpShown =
      currentAction === 'to_waiting' ? waitDateDrafts[t.id] ?? '' : t.followUpDate ?? '';
    const isOverdue = Boolean(preview && t.dueDate && t.dueDate < preview.date);
    const isFollowUpDue = Boolean(preview && followUpShown && followUpShown <= preview.date);
    return (
      <div
        key={t.id}
        className={`v31-shutdown-row is-action-${currentAction}`}
        data-shutdown-task-id={t.id}
        data-shutdown-group={group}
      >
        <div className="v31-shutdown-row-head">
          <div className="v31-shutdown-row-info">
            <div className="v31-shutdown-task-title">{t.title}</div>
            <div className="muted small v31-shutdown-row-meta">
              <span className="v31-shutdown-meta-project">{t.projectName || '日常事务'}</span>
              {group === 'waiting' ? (
                <>
                  <span className="badge badge-waiting">
                    {t.status === 'waiting' || waitingForShown
                      ? `等待中${waitingForShown ? ` · ${waitingForShown}` : ''}`
                      : '到期跟进'}
                  </span>
                  {followUpShown ? (
                    <span className={`tabular-nums${isFollowUpDue ? ' v31-shutdown-date-overdue' : ''}`}>
                      跟进 {followUpShown}
                    </span>
                  ) : null}
                </>
              ) : (
                <>
                  {t.priority ? (
                    <span className={`${getPriorityBadgeClass(t.priority)} tabular-nums`}>
                      {t.priority}
                    </span>
                  ) : null}
                  {t.dueDate ? (
                    <span className={`tabular-nums${isOverdue ? ' v31-shutdown-date-overdue' : ''}`}>
                      {isOverdue ? `已逾期 ${t.dueDate}` : `截止 ${t.dueDate}`}
                    </span>
                  ) : null}
                </>
              )}
            </div>
            {t.recommendedReason ? (
              <div className="v31-shutdown-reason" data-shutdown-reason="true">
                <span className="v31-shutdown-reason-dot" aria-hidden="true" />
                <span>{t.recommendedReason}</span>
              </div>
            ) : null}
          </div>
          {renderTaskControls(t, currentAction)}
        </div>
        {renderTaskExtras(t, currentAction)}
      </div>
    );
  };

  const renderWaitingInfoRow = (row: ShutdownDisplayTask) => {
    const isFollowUpDue = Boolean(preview && row.followUpDate && row.followUpDate <= preview.date);
    return (
      <div key={row.id} className="v31-shutdown-row v31-shutdown-row-static" data-shutdown-group="waiting">
        <div className="v31-shutdown-row-info">
          <div className="v31-shutdown-task-title">{row.title}</div>
          <div className="muted small v31-shutdown-row-meta">
            <span className="v31-shutdown-meta-project">{row.projectName || '日常事务'}</span>
            <span className="badge badge-waiting">
              {row.status === 'waiting' || row.waitingFor
                ? `等待中${row.waitingFor ? ` · ${row.waitingFor}` : ''}`
                : '到期跟进'}
            </span>
            {row.followUpDate ? (
              <span className={`tabular-nums${isFollowUpDue ? ' v31-shutdown-date-overdue' : ''}`}>
                跟进 {row.followUpDate}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="下班总结"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isActionBusy) onClose();
      }}
    >
      <div className="modal-card modal-card-wide modal-card-flex v31-shutdown-modal">
        <div className="modal-head v31-shutdown-modal-head">
          <div className="v31-shutdown-head-title">
            <h2>下班总结</h2>
            {preview ? (
              <span className="v31-shutdown-date-pill tabular-nums">
                {preview.date} · 今日已完成 {completedItems.length} 项
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭"
            disabled={isActionBusy}
            onClick={() => {
              if (!isActionBusy) onClose();
            }}
          >
            ✕
          </button>
        </div>

        <div className="modal-body v31-shutdown-body">
          {loading ? (
            <div className="muted small v31-shutdown-loading">正在整理今日回顾与明日安排…</div>
          ) : loadError || !preview ? (
            <div className="v31-shutdown-error-box">
              <div className="eod-wait-error" role="alert" data-shutdown-error="true">
                {loadError || '无法加载下班总结，请稍后重试。'}
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={onReload}
              >
                重新加载
              </button>
            </div>
          ) : receipt ? (
            <div className="v31-shutdown-receipt" data-shutdown-receipt="true">
              <div className="v31-shutdown-receipt-head">
                <span className="v31-shutdown-receipt-icon" aria-hidden="true">
                  {renderCheckIcon()}
                </span>
                <div>
                  <strong>今日下班总结已确认</strong>
                  <div className="muted small tabular-nums">{receipt.date}</div>
                </div>
              </div>
              <p className="v31-shutdown-receipt-summary">
                {receiptParts.length > 0
                  ? `已处理：${receiptParts.join(' · ')}`
                  : '今日无待调整条目，已记录完成。'}
              </p>
              {actionError ? (
                <div className="eod-wait-error" role="alert" data-shutdown-error="true">
                  {actionError}
                </div>
              ) : null}
              <div className="v31-shutdown-receipt-actions">
                {receipt.batchId ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-action="shutdown-undo"
                    disabled={isActionBusy}
                    onClick={onUndo}
                  >
                    {undoing ? '撤销中…' : '撤销本次总结'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={isActionBusy}
                  onClick={onClose}
                >
                  完成
                </button>
              </div>
            </div>
          ) : (
            <div className="v31-shutdown-sheet">
              <div className="v31-shutdown-overview">
                <div
                  className={`v31-shutdown-plan-bar is-${planSource}`}
                  data-plan-source={planSource}
                  role="status"
                >
                  <span className={`status-dot ${planSource === 'agent' ? 'online' : 'amber'}`} aria-hidden="true" />
                  <span>{planBannerText}</span>
                </div>
                <div className="v31-shutdown-kpis tabular-nums" aria-label="今日收口概览">
                  <span className="v31-shutdown-kpi">
                    <span className="v31-shutdown-kpi-label">完成</span>
                    <strong>{completedItems.length}</strong>
                  </span>
                  <span className="v31-shutdown-kpi">
                    <span className="v31-shutdown-kpi-label">待处置</span>
                    <strong className={grouped.dueTasks.length > 0 ? 'is-warn' : undefined}>
                      {grouped.dueTasks.length}
                    </strong>
                  </span>
                  <span className="v31-shutdown-kpi">
                    <span className="v31-shutdown-kpi-label">等待</span>
                    <strong>{grouped.waitingTasks.length}</strong>
                  </span>
                  <span className="v31-shutdown-kpi">
                    <span className="v31-shutdown-kpi-label">明日</span>
                    <strong>{tomorrowPlan.length}</strong>
                  </span>
                </div>
              </div>

              {actionError ? (
                <div className="eod-wait-error" role="alert" data-shutdown-error="true" data-eod-wait-error="true">
                  {actionError}
                </div>
              ) : null}

              <section className="v31-shutdown-section" data-shutdown-section="done">
                <div className="v31-shutdown-section-head">
                  <h3>
                    今日完成
                    <span className="badge badge-success tabular-nums">{completedItems.length}</span>
                  </h3>
                </div>
                {completedItems.length === 0 ? (
                  <div className="v31-shutdown-empty">今天暂无已完成任务</div>
                ) : (
                  <>
                    <ul className="v31-eod-list v31-eod-done-list">
                      {doneSlice.visible.map((item) => (
                        <li key={item.taskId || item.id || item.title} className="v31-eod-done-item">
                          <span className="v31-eod-done-mark" aria-hidden="true">
                            {renderCheckIcon()}
                          </span>
                          <span className="v31-eod-done-title">{item.title}</span>
                          <span className="v31-eod-done-proj muted small">
                            {item.projectName || '日常事务'}
                          </span>
                        </li>
                      ))}
                    </ul>
                    {renderExpandButton('done', doneSlice)}
                  </>
                )}
              </section>

              <section className="v31-shutdown-section" data-shutdown-section="due">
                <div className="v31-shutdown-section-head">
                  <h3>
                    到期及逾期未完成
                    <span className="badge badge-warn tabular-nums">{grouped.dueTasks.length}</span>
                  </h3>
                </div>
                {grouped.dueTasks.length === 0 ? (
                  <div className="v31-shutdown-empty">没有到期或逾期的未完成任务</div>
                ) : (
                  <>
                    <div className="v31-shutdown-list">
                      {dueSlice.visible.map((t) => renderUnfinishedRow(t, 'due'))}
                    </div>
                    {renderExpandButton('due', dueSlice)}
                  </>
                )}
              </section>

              <section className="v31-shutdown-section" data-shutdown-section="waiting">
                <div className="v31-shutdown-section-head">
                  <h3>
                    等待与到期跟进
                    <span className="badge badge-waiting tabular-nums">{grouped.waitingTasks.length}</span>
                  </h3>
                </div>
                {grouped.waitingTasks.length === 0 ? (
                  <div className="v31-shutdown-empty">没有等待或到期跟进事项</div>
                ) : (
                  <>
                    <div className="v31-shutdown-list">
                      {waitingSlice.visible.map((row) =>
                        row.actionTask ? renderUnfinishedRow(row.actionTask, 'waiting') : renderWaitingInfoRow(row)
                      )}
                    </div>
                    {renderExpandButton('waiting', waitingSlice)}
                  </>
                )}
              </section>

              <section className="v31-shutdown-section" data-shutdown-section="notes">
                <div className="v31-shutdown-section-head">
                  <h3>
                    今日随手记
                    <span className="badge badge-muted tabular-nums">{noteItems.length}</span>
                  </h3>
                </div>
                {noteItems.length === 0 ? (
                  <div className="v31-shutdown-empty">今天没有随手记</div>
                ) : (
                  <>
                    <ul className="v31-eod-list v31-eod-notes-list">
                      {notesSlice.visible.map((note) => (
                        <li key={note.id} className="v31-eod-note-item">
                          <span className="badge badge-muted v31-eod-note-cat">
                            {note.category || '其他'}
                          </span>
                          <span className="v31-eod-note-body">
                            <span>{note.content}</span>
                            <span className="muted small v31-eod-note-proj">
                              {note.projectName || '日常与通用事项'}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ul>
                    {renderExpandButton('notes', notesSlice)}
                  </>
                )}
              </section>

              <section className="v31-shutdown-section" data-shutdown-section="tomorrow">
                <div className="v31-shutdown-section-head">
                  <h3>
                    明日安排
                    <span className="badge badge-info tabular-nums">{tomorrowPlan.length}</span>
                  </h3>
                  <span className="v31-shutdown-focus-meter muted small tabular-nums" data-tomorrow-focus-count="true">
                    {preview.tomorrowDate} · 重点 {focusSummary.effectiveFocusCount}/3
                  </span>
                </div>
                {tomorrowPlan.length === 0 ? (
                  <div className="v31-shutdown-empty">明天暂无已安排任务</div>
                ) : (
                  <>
                    <ul className="v31-shutdown-tomorrow-list">
                      {tomorrowSlice.visible.map((entry) => {
                        const action = decisions[entry.taskId];
                        const canSelect =
                          top3CandidateIds.has(entry.taskId) &&
                          !remainingFixedSet.has(entry.taskId) &&
                          action !== 'complete' &&
                          action !== 'drop' &&
                          action !== 'to_waiting';
                        const isChecked = activeCandidateSet.has(entry.taskId);
                        return (
                          <li
                            key={entry.taskId}
                            className={`v31-shutdown-tomorrow-item${entry.isFocus ? ' is-focus' : ''}`}
                            data-tomorrow-task-id={entry.taskId}
                          >
                            {canSelect ? (
                              <input
                                type="checkbox"
                                aria-label={`设为明日重点：${entry.title}`}
                                checked={isChecked}
                                disabled={isActionBusy || (!isChecked && focusSummary.effectiveFocusCount >= 3)}
                                onChange={(e) => onToggleTop3(entry.taskId, e.target.checked)}
                              />
                            ) : (
                              <span
                                className={`v31-shutdown-tomorrow-dot${entry.isFocus ? ' is-focus' : ''}`}
                                aria-hidden="true"
                              />
                            )}
                            <span className="v31-shutdown-tomorrow-info">
                              <span className="v31-shutdown-task-title">{entry.title}</span>
                              <span className="muted small v31-shutdown-row-meta">
                                <span className="v31-shutdown-meta-project">
                                  {entry.projectName || '日常事务'}
                                </span>
                                {entry.priority ? (
                                  <span className={`${getPriorityBadgeClass(entry.priority)} tabular-nums`}>
                                    {entry.priority}
                                  </span>
                                ) : null}
                                {entry.sources.length > 0 ? (
                                  <span className="v31-shutdown-source-text">
                                    {entry.sources.join(' · ')}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                            {entry.isFocus ? <span className="badge badge-warn">重点</span> : null}
                          </li>
                        );
                      })}
                    </ul>
                    {renderExpandButton('tomorrow', tomorrowSlice)}
                  </>
                )}
                {standaloneCandidates.length > 0 ? (
                  <div className="v31-shutdown-candidate-box">
                    <span className="v31-shutdown-candidate-label muted small">也可设为明日重点</span>
                    <div className="v31-shutdown-candidate-list">
                      {standaloneCandidates.map((item) => {
                        const isChecked = activeCandidateSet.has(item.taskId);
                        return (
                          <label key={item.taskId} className="v31-shutdown-top3-item">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              disabled={isActionBusy || (!isChecked && focusSummary.effectiveFocusCount >= 3)}
                              onChange={(e) => onToggleTop3(item.taskId, e.target.checked)}
                            />
                            <span className="v31-shutdown-top3-title">{item.title}</span>
                            <span className="muted small v31-shutdown-top3-meta">
                              {item.projectName || '日常事务'}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </section>
            </div>
          )}
        </div>

        {!receipt ? (
          <div className="modal-foot modal-foot-split v31-shutdown-foot">
            <button
              type="button"
              className="btn"
              disabled={isActionBusy}
              onClick={() => {
                if (!isActionBusy) onClose();
              }}
            >
              稍后再收
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-action="shutdown-commit"
              disabled={isActionBusy || loading || !preview}
              onClick={onCommit}
            >
              {committing ? '提交中…' : '一键确认并结束今天'}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
