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

interface ShutdownPreviewResponse {
  ok: true;
  date: string;
  tomorrowDate: string;
  planSource?: ShutdownPlanSource;
  unfinishedTasks: ShutdownUnfinishedItem[];
  completedTodayCount: number;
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

interface ShutdownDraft {
  preview: {
    date: string;
    tomorrowDate: string;
    unfinishedTasks: readonly Pick<ShutdownUnfinishedItem, 'id' | 'title' | 'version'>[];
    tomorrowTop3: readonly { taskId: string }[];
  };
  decisions: Record<string, ShutdownDecisionAction>;
  waitForDrafts: Record<string, string>;
  waitDateDrafts: Record<string, string>;
  selectedTop3: Record<string, boolean>;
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

  const decisionItems = preview.unfinishedTasks.map((t) => {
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

  const tomorrowTop3Ids = preview.tomorrowTop3
    .filter((item) => {
      const act = decisions[item.taskId];
      return Boolean(selectedTop3[item.taskId]) && act !== 'complete' && act !== 'drop';
    })
    .map((item) => item.taskId)
    .slice(0, 3);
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
      for (const item of res.tomorrowTop3.slice(0, 3)) {
        const act = initDecisions[item.taskId];
        if (act !== 'complete' && act !== 'drop') {
          initTop3[item.taskId] = true;
        }
      }
      setSelectedTop3(initTop3);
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
    if (isActionBusy) return;
    setSelectedTop3((prev) => {
      if (checked) {
        const currentCount = Object.values(prev).filter(Boolean).length;
        if (currentCount >= 3) {
          showToast('明日重点最多勾选 3 项', 'warning');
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
  const planBannerText =
    planSource === 'agent' ? 'AI 助手已为你选好方案' : '助手离线，已按规则预选方案';

  const receiptParts: string[] = [];
  if (receipt) {
    if (receipt.counts.defer_tomorrow > 0) receiptParts.push(`顺延明日 ${receipt.counts.defer_tomorrow} 项`);
    if (receipt.counts.to_waiting > 0) receiptParts.push(`转为等待 ${receipt.counts.to_waiting} 项`);
    if (receipt.counts.complete > 0) receiptParts.push(`标为完成 ${receipt.counts.complete} 项`);
    if (receipt.counts.keep_today > 0) receiptParts.push(`保持今日 ${receipt.counts.keep_today} 项`);
    if (receipt.counts.drop > 0) receiptParts.push(`放弃 ${receipt.counts.drop} 项`);
    if (receipt.counts.tomorrowTop3 > 0) receiptParts.push(`明日重点 ${receipt.counts.tomorrowTop3} 项`);
  }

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
        <div className="modal-head">
          <div className="v31-shutdown-head-title">
            <h2>下班总结</h2>
            {preview ? (
              <span className="muted small tabular-nums">
                {preview.date} · 今日已完成 {preview.completedTodayCount} 项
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
            <div className="muted small v31-shutdown-loading">正在整理今日任务与明日重点…</div>
          ) : loadError || !preview ? (
            <div className="v31-shutdown-error-box">
              <div className="eod-wait-error" role="alert" data-shutdown-error="true">
                {loadError || '无法加载下班总结，请稍后重试。'}
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void loadPreview()}
              >
                重新加载
              </button>
            </div>
          ) : receipt ? (
            <div className="v31-shutdown-receipt" data-shutdown-receipt="true">
              <div className="v31-shutdown-receipt-head">
                <span className="status-dot online" aria-hidden="true" />
                <strong>今日下班总结已确认</strong>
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
                    onClick={() => void handleUndoCommit()}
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
              <div
                className={`v31-shutdown-plan-bar is-${planSource}`}
                data-plan-source={planSource}
                role="status"
              >
                <span className={`status-dot ${planSource === 'agent' ? 'online' : 'amber'}`} aria-hidden="true" />
                <span>{planBannerText}</span>
              </div>

              {actionError ? (
                <div className="eod-wait-error" role="alert" data-shutdown-error="true" data-eod-wait-error="true">
                  {actionError}
                </div>
              ) : null}

              <section className="v31-shutdown-section" data-shutdown-section="unfinished">
                <div className="v31-shutdown-section-head">
                  <h3>今日未完成任务</h3>
                  <span className="muted small tabular-nums">
                    共 {preview.unfinishedTasks.length} 项
                  </span>
                </div>

                {preview.unfinishedTasks.length === 0 ? (
                  <div className="v31-shutdown-empty">
                    今日任务已全部清空，可以直接确认结束今天。
                  </div>
                ) : (
                  <div className="v31-shutdown-list">
                    {preview.unfinishedTasks.map((t) => {
                      const currentAction = decisions[t.id] ?? 'defer_tomorrow';
                      return (
                        <div
                          key={t.id}
                          className="v31-shutdown-row"
                          data-shutdown-task-id={t.id}
                        >
                          <div className="v31-shutdown-row-head">
                            <div className="v31-shutdown-row-info">
                              <div className="v31-shutdown-task-title">{t.title}</div>
                              <div className="muted small v31-shutdown-row-meta">
                                <span>{t.projectName || '日常事务'}</span>
                                <span aria-hidden="true">·</span>
                                <span className="tabular-nums">{t.priority}</span>
                                {t.dueDate ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="tabular-nums">截止 {t.dueDate}</span>
                                  </>
                                ) : null}
                              </div>
                              {t.recommendedReason ? (
                                <div className="v31-shutdown-reason" data-shutdown-reason="true">
                                  {t.recommendedReason}
                                </div>
                              ) : null}
                            </div>

                            <div className="toolbar-group v31-shutdown-row-controls">
                              <select
                                className="select"
                                aria-label={`处置 ${t.title}`}
                                value={currentAction}
                                disabled={isActionBusy}
                                onChange={(e) => {
                                  const next = normalizeAction(e.target.value);
                                  setActionError(null);
                                  setDecisions((prev) => ({ ...prev, [t.id]: next }));
                                  if (next === 'complete' || next === 'drop') {
                                    setSelectedTop3((prev) => (prev[t.id] ? { ...prev, [t.id]: false } : prev));
                                  }
                                }}
                              >
                                <option value="defer_tomorrow">顺延明日</option>
                                <option value="to_waiting">转为等待</option>
                                <option value="keep_today">保持今日</option>
                                <option value="complete">标为完成</option>
                                <option value="drop">放弃</option>
                              </select>
                            </div>
                          </div>

                          {currentAction === 'to_waiting' ? (
                            <div className="eod-wait-inline" data-form="eod-wait-form">
                              <input
                                type="text"
                                className="input eod-wait-input"
                                value={waitForDrafts[t.id] ?? ''}
                                onChange={(e) => {
                                  setActionError(null);
                                  setWaitForDrafts((prev) => ({ ...prev, [t.id]: e.target.value }));
                                }}
                                placeholder="等待对象（如：客户张工）"
                                aria-label={`等待对象：${t.title}`}
                                disabled={isActionBusy}
                              />
                              <input
                                type="date"
                                className="input eod-wait-date"
                                value={waitDateDrafts[t.id] ?? ''}
                                onChange={(e) =>
                                  setWaitDateDrafts((prev) => ({ ...prev, [t.id]: e.target.value }))
                                }
                                aria-label={`预计跟进日期：${t.title}`}
                                disabled={isActionBusy}
                              />
                            </div>
                          ) : null}

                          {currentAction === 'defer_tomorrow' && t.postponeImpact?.hasRisks ? (
                            <div className="v31-impact-hint">{t.postponeImpact.summaryZh}</div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="v31-shutdown-section" data-shutdown-section="tomorrow-top3">
                <div className="v31-shutdown-section-head">
                  <h3>明日重点预览</h3>
                  <span className="muted small tabular-nums">
                    {preview.tomorrowDate} · 已选 {Object.values(selectedTop3).filter(Boolean).length}/3
                  </span>
                </div>

                {preview.tomorrowTop3.length === 0 ? (
                  <div className="v31-shutdown-empty">暂无明日重点候选</div>
                ) : (
                  <div className="v31-shutdown-top3-list">
                    {preview.tomorrowTop3.map((item) => (
                      <label key={item.taskId} className="v31-shutdown-top3-item">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedTop3[item.taskId])}
                          disabled={isActionBusy}
                          onChange={(e) => handleToggleTop3(item.taskId, e.target.checked)}
                        />
                        <span className="v31-shutdown-top3-title">{item.title}</span>
                        <span className="muted small v31-shutdown-top3-meta">
                          {item.projectName || '日常事务'} · {item.priority}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>

        {!receipt ? (
          <div className="modal-foot modal-foot-split">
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
              onClick={() => void handleCommit()}
            >
              {committing ? '提交中…' : '一键确认并结束今天'}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
