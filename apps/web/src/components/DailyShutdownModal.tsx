import React, { useEffect, useRef, useState } from 'react';
import { apiFetch, todayYmdLocal } from '../lib/api';
import { useWorkbench } from '../store/useWorkbenchStore';
import { VoiceTextarea } from './VoiceInput';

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
  postponeImpact: {
    hasRisks: boolean;
    riskLevel: string;
    summaryZh: string;
  };
}

interface ShutdownProgressDraft {
  projectId: string | null;
  projectName: string;
  completedCount: number;
  noteCount: number;
  draftContent: string;
}

interface ShutdownPreviewResponse {
  ok: true;
  date: string;
  tomorrowDate: string;
  unfinishedTasks: ShutdownUnfinishedItem[];
  completedTodayCount: number;
  progressDrafts: ShutdownProgressDraft[];
  tomorrowTop3: Array<{
    taskId: string;
    title: string;
    priority: string;
    projectName: string;
    dueDate: string;
  }>;
  tomorrowBlocks: Array<{
    taskId: string;
    title: string;
    date: string;
    start: string;
    end: string;
    projectName: string;
  }>;
}

type TaskDispositionChoice =
  | 'keep'
  | 'postpone_tomorrow'
  | 'reschedule'
  | 'to_waiting'
  | 'done'
  | 'drop_today'
  | 'cancel';

interface WaitReceipt {
  batchId: string | null;
  waitingFor: string;
  followUpDate: string;
}

interface DailyShutdownModalProps {
  onClose: () => void;
}

export function DailyShutdownModal({ onClose }: DailyShutdownModalProps) {
  const { runAction, dismissEodReadyNotice, showToast, getAccountSession } = useWorkbench();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [loading, setLoading] = useState(true);
  const [committing, setCommitting] = useState(false);
  const [preview, setPreview] = useState<ShutdownPreviewResponse | null>(null);
  const mountSessionRef = useRef(getAccountSession());

  const [dispositions, setDispositions] = useState<Record<string, TaskDispositionChoice>>({});
  const [rescheduleDates, setRescheduleDates] = useState<Record<string, string>>({});
  const [waitFormTaskId, setWaitFormTaskId] = useState<string | null>(null);
  const [waitForDrafts, setWaitForDrafts] = useState<Record<string, string>>({});
  const [waitDateDrafts, setWaitDateDrafts] = useState<Record<string, string>>({});
  const [waitPrevChoice, setWaitPrevChoice] = useState<Record<string, TaskDispositionChoice>>({});
  const [waitBusyTaskId, setWaitBusyTaskId] = useState<string | null>(null);
  const [waitError, setWaitError] = useState<string | null>(null);
  const [waitReceipts, setWaitReceipts] = useState<Record<string, WaitReceipt>>({});
  const [taskVersions, setTaskVersions] = useState<Record<string, number>>({});
  const [progressEnabled, setProgressEnabled] = useState<Record<string, boolean>>({});
  const [progressTexts, setProgressTexts] = useState<Record<string, string>>({});
  const [selectedTop3, setSelectedTop3] = useState<Record<string, boolean>>({});
  const [selectedBlocks, setSelectedBlocks] = useState<Record<string, boolean>>({});
  const mountedRef = useRef(true);
  const waitBusyRef = useRef(false);
  const committingRef = useRef(false);
  const isActionBusy = Boolean(waitBusyTaskId) || committing;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || isActionBusy) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActionBusy, onClose]);

  useEffect(() => {
    let active = true;
    const startSession = mountSessionRef.current;
    const isCurrent = () => {
      if (!active) return false;
      const cur = getAccountSession();
      return cur.generation === startSession.generation && cur.userId === startSession.userId;
    };
    const today = todayYmdLocal();
    void apiFetch<ShutdownPreviewResponse>(`/api/shutdown/preview?date=${encodeURIComponent(today)}`)
      .then((res) => {
        if (!isCurrent()) return;
        setPreview(res);
        const initDisp: Record<string, TaskDispositionChoice> = {};
        const initRescheduleDates: Record<string, string> = {};
        const initWaitFor: Record<string, string> = {};
        const initWaitDates: Record<string, string> = {};
        const initVersions: Record<string, number> = {};
        for (const t of res.unfinishedTasks) {
          initDisp[t.id] = 'postpone_tomorrow';
          initRescheduleDates[t.id] = res.tomorrowDate;
          initWaitFor[t.id] = t.waitingFor ?? '';
          initWaitDates[t.id] = t.followUpDate || res.tomorrowDate;
          initVersions[t.id] = t.version;
        }
        setDispositions(initDisp);
        setRescheduleDates(initRescheduleDates);
        setWaitForDrafts(initWaitFor);
        setWaitDateDrafts(initWaitDates);
        setTaskVersions(initVersions);

        const initPE: Record<string, boolean> = {};
        const initPT: Record<string, string> = {};
        for (const p of res.progressDrafts) {
          const k = p.projectId ?? '__general__';
          initPE[k] = true;
          initPT[k] = p.draftContent;
        }
        setProgressEnabled(initPE);
        setProgressTexts(initPT);

        const initTop3: Record<string, boolean> = {};
        for (const item of res.tomorrowTop3) initTop3[item.taskId] = true;
        setSelectedTop3(initTop3);

        const initBlocks: Record<string, boolean> = {};
        for (const blk of res.tomorrowBlocks) initBlocks[blk.taskId] = true;
        setSelectedBlocks(initBlocks);
      })
      .catch((err) => {
        if (!isCurrent()) return;
        showToast(err instanceof Error ? err.message : '加载下班总结预览失败，请稍后重试', 'error');
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [getAccountSession, showToast]);

  const openWaitForm = (t: ShutdownUnfinishedItem, explicitPrevChoice?: TaskDispositionChoice) => {
    if (waitBusyRef.current || committingRef.current) return;
    setWaitError(null);
    const currentChoice = explicitPrevChoice ?? (dispositions[t.id] ?? 'postpone_tomorrow');
    if (currentChoice !== 'to_waiting') {
      setWaitPrevChoice((prev) => ({ ...prev, [t.id]: currentChoice }));
    }
    setDispositions((prev) => {
      const next: Record<string, TaskDispositionChoice> = { ...prev, [t.id]: 'to_waiting' };
      if (waitFormTaskId && waitFormTaskId !== t.id && next[waitFormTaskId] === 'to_waiting') {
        next[waitFormTaskId] = waitPrevChoice[waitFormTaskId] ?? 'postpone_tomorrow';
      }
      return next;
    });
    setWaitForDrafts((prev) => ({ ...prev, [t.id]: prev[t.id] ?? t.waitingFor ?? '' }));
    setWaitDateDrafts((prev) => ({
      ...prev,
      [t.id]: prev[t.id] ?? (t.followUpDate || preview?.tomorrowDate || ''),
    }));
    setWaitFormTaskId(t.id);
  };

  const cancelWaitForm = (taskId: string) => {
    if (waitBusyRef.current || committingRef.current) return;
    setWaitError(null);
    setWaitFormTaskId((cur) => (cur === taskId ? null : cur));
    setDispositions((prev) => {
      if (prev[taskId] !== 'to_waiting') return prev;
      return { ...prev, [taskId]: waitPrevChoice[taskId] ?? 'postpone_tomorrow' };
    });
  };

  const findUnconfirmedWaitTaskId = (): string | null => {
    if (waitFormTaskId) return waitFormTaskId;
    if (!preview) return null;
    const pending = preview.unfinishedTasks.find((t) => dispositions[t.id] === 'to_waiting');
    return pending ? pending.id : null;
  };

  const guardStepLeave = (targetStep: 1 | 2 | 3) => {
    if (waitBusyRef.current || committingRef.current) return;
    if (targetStep !== 1) {
      const unconfirmedId = findUnconfirmedWaitTaskId();
      if (unconfirmedId) {
        setWaitFormTaskId(unconfirmedId);
        setStep(1);
        const msg = '请先点击「确认转等待」或「取消」，再继续下班收口';
        setWaitError(msg);
        showToast(msg, 'error');
        return;
      }
    }
    setWaitError(null);
    setStep(targetStep);
  };

  const handleConfirmWait = async (e: React.FormEvent, t: ShutdownUnfinishedItem) => {
    e.preventDefault();
    if (waitBusyRef.current || committingRef.current) return;
    const waitingFor = (waitForDrafts[t.id] ?? '').trim();
    const followUpDate = (waitDateDrafts[t.id] ?? '').trim();
    if (!waitingFor) {
      const msg = '请填写等待对象';
      setWaitError(msg);
      showToast(msg, 'error');
      return;
    }
    const startSession = mountSessionRef.current;
    const isCurrent = () => {
      if (!mountedRef.current) return false;
      const cur = getAccountSession();
      return cur.generation === startSession.generation && cur.userId === startSession.userId;
    };
    if (!isCurrent()) return;
    waitBusyRef.current = true;
    setWaitBusyTaskId(t.id);
    setWaitError(null);
    try {
      const payload: Record<string, unknown> = {
        id: t.id,
        waitingFor,
        followUpDate,
      };
      const res = await runAction<{ task?: { version?: number } }>(
        'task.to_waiting',
        payload,
        {
          baseVersion: taskVersions[t.id] ?? t.version,
          toastMessage: '已转为等待，可一键撤销',
        }
      );
      if (!isCurrent()) return;
      const nextVersion = res.data?.task?.version;
      if (typeof nextVersion === 'number') {
        setTaskVersions((prev) => ({ ...prev, [t.id]: nextVersion }));
      }
      setWaitReceipts((prev) => ({
        ...prev,
        [t.id]: {
          batchId: res.batchId ?? null,
          waitingFor,
          followUpDate,
        },
      }));
      setDispositions((prev) => ({ ...prev, [t.id]: 'keep' }));
      setWaitFormTaskId((cur) => (cur === t.id ? null : cur));
    } catch (err) {
      if (isCurrent()) {
        setWaitError(err instanceof Error ? err.message : '转为等待失败，请稍后重试');
      }
    } finally {
      waitBusyRef.current = false;
      if (isCurrent()) setWaitBusyTaskId(null);
    }
  };

  const handleUndoWait = async (t: ShutdownUnfinishedItem) => {
    const receipt = waitReceipts[t.id];
    if (!receipt?.batchId || waitBusyRef.current || committingRef.current) return;
    const startSession = mountSessionRef.current;
    const isCurrent = () => {
      if (!mountedRef.current) return false;
      const cur = getAccountSession();
      return cur.generation === startSession.generation && cur.userId === startSession.userId;
    };
    if (!isCurrent()) return;
    waitBusyRef.current = true;
    setWaitBusyTaskId(t.id);
    setWaitError(null);
    try {
      await runAction(
        'inbox.undo',
        { batchId: receipt.batchId },
        { toastMessage: '已撤销转等待' }
      );
      if (!isCurrent()) return;
      setWaitReceipts((prev) => {
        const next = { ...prev };
        delete next[t.id];
        return next;
      });
      setTaskVersions((prev) => ({
        ...prev,
        [t.id]: (prev[t.id] ?? t.version) + 1,
      }));
      setDispositions((prev) => ({
        ...prev,
        [t.id]: waitPrevChoice[t.id] ?? 'postpone_tomorrow',
      }));
    } catch (err) {
      if (isCurrent()) {
        setWaitError(err instanceof Error ? err.message : '撤销转等待失败，请稍后重试');
      }
    } finally {
      waitBusyRef.current = false;
      if (isCurrent()) setWaitBusyTaskId(null);
    }
  };

  const handleCommit = async () => {
    if (!preview || committingRef.current || waitBusyRef.current) return;
    const startSession = mountSessionRef.current;
    const isCurrent = () => {
      if (!mountedRef.current) return false;
      const cur = getAccountSession();
      return cur.generation === startSession.generation && cur.userId === startSession.userId;
    };
    if (!isCurrent()) return;
    const unconfirmedId = findUnconfirmedWaitTaskId();
    if (unconfirmedId) {
      setWaitFormTaskId(unconfirmedId);
      setStep(1);
      const msg = '请先点击「确认转等待」或「取消」，再继续下班收口';
      setWaitError(msg);
      showToast(msg, 'error');
      return;
    }
    committingRef.current = true;
    setCommitting(true);
    setWaitError(null);
    try {
      const taskDispositions = preview.unfinishedTasks
        .filter((t) => dispositions[t.id] && dispositions[t.id] !== 'keep')
        .map((t) => {
          const action = dispositions[t.id] as Exclude<TaskDispositionChoice, 'keep'>;
          return {
            taskId: t.id,
            action,
            baseVersion: taskVersions[t.id] ?? t.version,
            ...(action === 'reschedule'
              ? { dueDate: rescheduleDates[t.id] || preview.tomorrowDate }
              : {}),
            ...(action === 'to_waiting'
              ? {
                  waitingFor: (waitForDrafts[t.id] ?? '').trim(),
                  followUpDate: (waitDateDrafts[t.id] ?? '').trim(),
                }
              : {}),
          };
        });

      const progressNotes = preview.progressDrafts
        .filter((p) => {
          const k = p.projectId ?? '__general__';
          return progressEnabled[k] && (progressTexts[k] ?? '').trim().length > 0;
        })
        .map((p) => {
          const k = p.projectId ?? '__general__';
          return {
            projectId: p.projectId,
            content: (progressTexts[k] ?? '').trim(),
            category: '进展沉淀',
          };
        });

      const tomorrowTop3Ids = preview.tomorrowTop3
        .filter((t) => selectedTop3[t.taskId])
        .map((t) => t.taskId)
        .slice(0, 3);

      const tomorrowBlocks = preview.tomorrowBlocks
        .filter((b) => selectedBlocks[b.taskId])
        .map((b) => ({
          taskId: b.taskId,
          date: b.date,
          start: b.start,
          end: b.end,
        }));

      await runAction(
        'shutdown.commit',
        {
          date: preview.date,
          tomorrowDate: preview.tomorrowDate,
          taskDispositions,
          progressNotes,
          tomorrowTop3Ids,
          tomorrowBlocks,
        },
        { toastMessage: '下班总结已提交，可一键撤销' }
      );
      if (!isCurrent()) return;
      dismissEodReadyNotice();
      onClose();
    } catch (err) {
      if (isCurrent()) {
        setWaitError(err instanceof Error ? err.message : '提交下班总结失败，请稍后重试');
      }
    } finally {
      committingRef.current = false;
      if (isCurrent()) setCommitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="下班 2 分钟收口仪式">
      <div className="modal-card v31-modal-lg">
        <div className="modal-head">
          <div>
            <h3 className="modal-title">下班 2 分钟收口仪式</h3>
            <p className="muted small">
              {preview
                ? `${preview.date} · 今日已完成 ${preview.completedTodayCount} 项 · 明日（${preview.tomorrowDate}）预演`
                : '正在汇总今日进度与明日空档…'}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn"
            disabled={isActionBusy}
            onClick={() => {
              if (!isActionBusy) onClose();
            }}
            aria-label="关闭下班收口"
          >
            ✕
          </button>
        </div>

        <div className="v31-stepper" role="tablist" aria-label="下班收口三步向导">
          <button
            type="button"
            role="tab"
            aria-selected={step === 1}
            className={`v31-step-tab ${step === 1 ? 'is-active' : ''}`}
            disabled={isActionBusy}
            onClick={() => guardStepLeave(1)}
          >
            1. 未完清账（{preview?.unfinishedTasks.length ?? 0}）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={step === 2}
            className={`v31-step-tab ${step === 2 ? 'is-active' : ''}`}
            disabled={isActionBusy}
            onClick={() => guardStepLeave(2)}
          >
            2. 进展沉淀（{preview?.progressDrafts.length ?? 0}）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={step === 3}
            className={`v31-step-tab ${step === 3 ? 'is-active' : ''}`}
            disabled={isActionBusy}
            onClick={() => guardStepLeave(3)}
          >
            3. 明日预演
          </button>
        </div>

        <div className="v31-modal-scroll">
          {waitError ? (
            <div className="eod-wait-error" role="alert" data-eod-wait-error="true">
              {waitError}
            </div>
          ) : null}
          {loading ? (
            <div className="muted small">正在准备收口清单…</div>
          ) : !preview ? (
            <div className="empty-state">无法获取收口预览，请稍后重试。</div>
          ) : step === 1 ? (
            preview.unfinishedTasks.length === 0 ? (
              <div className="empty-state">
                <strong>今日到期任务已全部清零</strong>
              </div>
            ) : (
              preview.unfinishedTasks.map((t) => {
                const choice = dispositions[t.id] ?? 'postpone_tomorrow';
                const waitFormOpen = waitFormTaskId === t.id;
                const waitReceipt = waitReceipts[t.id];
                const rowBusy = waitBusyTaskId === t.id;
                return (
                  <div key={t.id} className="v31-shutdown-row" data-shutdown-task-id={t.id}>
                    <div className="v31-shutdown-row-head">
                      <div className="v31-shutdown-row-info">
                        <strong>{t.title}</strong>
                        <div className="muted small v31-shutdown-row-meta">
                          {t.projectName ? `${t.projectName} · ` : ''}优先级 {t.priority}
                        </div>
                      </div>
                      <div className="toolbar-group v31-shutdown-row-controls">
                        <select
                          className="select select-sm"
                          aria-label={`处理方式：${t.title}`}
                          value={choice}
                          disabled={isActionBusy}
                          onChange={(e) => {
                            const prevChoice = choice;
                            const next = e.target.value as TaskDispositionChoice;
                            if (next === 'to_waiting') {
                              openWaitForm(t, prevChoice);
                            } else {
                              setWaitError(null);
                              setDispositions((prev) => ({
                                ...prev,
                                [t.id]: next,
                              }));
                              if (waitFormTaskId === t.id) {
                                setWaitFormTaskId(null);
                              }
                            }
                          }}
                        >
                          <option value="postpone_tomorrow">顺延明天（{preview.tomorrowDate}）</option>
                          <option value="reschedule">改期</option>
                          <option value="to_waiting">转为等待</option>
                          <option value="done">标记已完成</option>
                          <option value="drop_today">移出今日聚焦</option>
                          <option value="cancel">放弃 / 取消</option>
                          <option value="keep">暂不调整</option>
                        </select>
                        {choice === 'reschedule' ? (
                          <input
                            type="date"
                            className="input input-sm"
                            aria-label={`改期日期：${t.title}`}
                            disabled={isActionBusy}
                            value={rescheduleDates[t.id] ?? preview.tomorrowDate}
                            onChange={(e) =>
                              setRescheduleDates((prev) => ({ ...prev, [t.id]: e.target.value }))
                            }
                          />
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost eod-wait-open-btn"
                          data-action="eod-wait-open"
                          disabled={isActionBusy}
                          onClick={() => (waitFormOpen ? cancelWaitForm(t.id) : openWaitForm(t))}
                        >
                          转等待
                        </button>
                      </div>
                    </div>
                    {waitFormOpen ? (
                      <form
                        className="eod-wait-inline"
                        data-form="eod-wait-form"
                        onSubmit={(e) => void handleConfirmWait(e, t)}
                      >
                        <input
                          type="text"
                          className="input input-sm eod-wait-input"
                          name="waitingFor"
                          maxLength={200}
                          placeholder="等待对象（如：客户/厂商）"
                          aria-label={`等待对象：${t.title}`}
                          disabled={isActionBusy}
                          value={waitForDrafts[t.id] ?? ''}
                          onChange={(e) =>
                            setWaitForDrafts((prev) => ({ ...prev, [t.id]: e.target.value }))
                          }
                          required
                          autoFocus
                        />
                        <input
                          type="date"
                          className="input input-sm tabular-nums eod-wait-date"
                          name="followUpDate"
                          aria-label={`跟进日期：${t.title}`}
                          disabled={isActionBusy}
                          value={waitDateDrafts[t.id] ?? preview.tomorrowDate}
                          onChange={(e) =>
                            setWaitDateDrafts((prev) => ({ ...prev, [t.id]: e.target.value }))
                          }
                        />
                        <div className="eod-wait-actions">
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            data-action="eod-wait-cancel"
                            disabled={isActionBusy}
                            onClick={() => cancelWaitForm(t.id)}
                          >
                            取消
                          </button>
                          <button
                            type="submit"
                            className="btn btn-sm btn-primary"
                            data-action="eod-wait-confirm"
                            disabled={isActionBusy}
                          >
                            {rowBusy ? '保存中…' : '确认转等待'}
                          </button>
                        </div>
                      </form>
                    ) : null}
                    {waitReceipt ? (
                      <div className="eod-wait-receipt" role="status" data-eod-wait-receipt="true">
                        <span>
                          已转等待 · 对象：{waitReceipt.waitingFor}
                          {waitReceipt.followUpDate ? ` · 跟进 ${waitReceipt.followUpDate}` : ''}
                        </span>
                        {waitReceipt.batchId ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost btn-danger"
                            data-action="eod-wait-undo"
                            disabled={isActionBusy}
                            onClick={() => void handleUndoWait(t)}
                          >
                            撤销
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {choice === 'postpone_tomorrow' && t.postponeImpact.hasRisks ? (
                      <div
                        className={`v31-impact-hint ${t.postponeImpact.riskLevel === 'high' ? 'is-high' : ''}`}
                      >
                        明日冲突预检：{t.postponeImpact.summaryZh}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )
          ) : step === 2 ? (
            preview.progressDrafts.length === 0 ? (
              <div className="empty-state">
                <strong>今日暂无已完成的任务或随手记</strong>
              </div>
            ) : (
              preview.progressDrafts.map((p) => {
                const k = p.projectId ?? '__general__';
                return (
                  <div key={k} className="v31-shutdown-row">
                    <label className="toolbar-group">
                      <input
                        type="checkbox"
                        checked={Boolean(progressEnabled[k])}
                        onChange={(e) =>
                          setProgressEnabled((prev) => ({ ...prev, [k]: e.target.checked }))
                        }
                      />
                      <strong>{p.projectName}</strong>
                      <span className="muted small">
                        完成 {p.completedCount} 项 · 记录 {p.noteCount} 条
                      </span>
                    </label>
                    <VoiceTextarea
                      rows={3}
                      value={progressTexts[k] ?? ''}
                      onChange={(nextVal) =>
                        setProgressTexts((prev) => ({ ...prev, [k]: nextVal }))
                      }
                      projectId={p.projectId}
                      aria-label={`${p.projectName}当日进展草稿`}
                    />
                  </div>
                );
              })
            )
          ) : (
            <div className="form-grid">
              <div className="v31-shutdown-row">
                <strong>明日建议 TOP 3（{preview.tomorrowDate}）</strong>
                {preview.tomorrowTop3.length === 0 ? (
                  <span className="muted small">暂无待补位任务</span>
                ) : (
                  preview.tomorrowTop3.map((item) => (
                    <label key={item.taskId} className="toolbar-group small">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedTop3[item.taskId])}
                        onChange={(e) =>
                          setSelectedTop3((prev) => ({ ...prev, [item.taskId]: e.target.checked }))
                        }
                      />
                      <span>
                        {item.title}
                        {item.projectName ? `（${item.projectName}）` : ''} · 优先级 {item.priority}
                      </span>
                    </label>
                  ))
                )}
              </div>

              <div className="v31-shutdown-row">
                <strong>明日建议专注时间块</strong>
                {preview.tomorrowBlocks.length === 0 ? (
                  <span className="muted small">暂无可排入的时间块</span>
                ) : (
                  preview.tomorrowBlocks.map((blk) => (
                    <label key={blk.taskId} className="toolbar-group small">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedBlocks[blk.taskId])}
                        onChange={(e) =>
                          setSelectedBlocks((prev) => ({ ...prev, [blk.taskId]: e.target.checked }))
                        }
                      />
                      <span className="tabular-nums">
                        {blk.start}–{blk.end} · {blk.title}
                        {blk.projectName ? `（${blk.projectName}）` : ''}
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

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
          <div className="toolbar-group">
            {step > 1 ? (
              <button
                type="button"
                className="btn"
                disabled={isActionBusy}
                onClick={() => guardStepLeave(step === 3 ? 2 : 1)}
              >
                上一步
              </button>
            ) : null}
            {step < 3 ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={isActionBusy}
                onClick={() => guardStepLeave(step === 1 ? 2 : 3)}
              >
                下一步
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={isActionBusy || loading}
                onClick={() => void handleCommit()}
              >
                {committing ? '提交中…' : '完成收口（可一键撤销）'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
