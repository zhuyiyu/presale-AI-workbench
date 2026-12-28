import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api';
import {
  FollowupDraftRequestController,
  type FollowupDraftPayload,
} from '../lib/followup-draft-request';
import type { TaskItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';
import { VoiceTextarea } from './VoiceInput';

interface FollowupDraftModalProps {
  task: TaskItem;
  onClose: () => void;
}

const ROLE_LABELS: Record<string, string> = {
  client: '客户',
  vendor: '厂商 / 供应商',
  colleague: '内部同事',
  leader: '上级领导',
  other: '其他',
};

export const FOLLOWUP_DRAFT_CONTEXT_LABEL = '正在梳理项目上下文与对接语气…';
export const FOLLOWUP_DRAFT_POLISH_LABEL = '正在润色催办话术，通常需要 5–8 秒…';
export const FOLLOWUP_DRAFT_POLISH_AFTER_MS = 1800;

export type FollowupDraftStageKey = 'context' | 'polish';

export interface FollowupDraftStageInfo {
  key: FollowupDraftStageKey;
  label: string;
}

export function getFollowupDraftStage(elapsedMs: number): FollowupDraftStageInfo {
  const safeElapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  if (safeElapsed >= FOLLOWUP_DRAFT_POLISH_AFTER_MS) {
    return { key: 'polish', label: FOLLOWUP_DRAFT_POLISH_LABEL };
  }
  return { key: 'context', label: FOLLOWUP_DRAFT_CONTEXT_LABEL };
}

export function FollowupDraftSkeleton() {
  return (
    <div className="fu-skeleton-card" data-testid="followup-draft-skeleton" aria-hidden="true">
      <div className="fu-skeleton-lines">
        <span className="fu-skeleton-line fu-line-1" />
        <span className="fu-skeleton-line fu-line-2" />
        <span className="fu-skeleton-line fu-line-3" />
      </div>
      <div className="fu-skeleton-card-foot">
        <span className="fu-skeleton-mic" />
      </div>
    </div>
  );
}

export interface FollowupDraftFormBodyProps {
  loading: boolean;
  stage: FollowupDraftStageInfo;
  draft: string;
  source: 'ai' | 'template';
  submitting: boolean;
  snoozeWorkdays: number;
  appendProjectNote: boolean;
  projectId?: string | null;
  onDraftChange: (nextValue: string) => void;
  onSnoozeWorkdaysChange: (nextValue: number) => void;
  onAppendProjectNoteChange: (nextValue: boolean) => void;
  onRegenerate: () => void;
  onClose: () => void;
  onCopyOnly: () => void;
  onCopyAndRecord: () => void;
}

export function FollowupDraftFormBody({
  loading,
  stage,
  draft,
  source,
  submitting,
  snoozeWorkdays,
  appendProjectNote,
  projectId,
  onDraftChange,
  onSnoozeWorkdaysChange,
  onAppendProjectNoteChange,
  onRegenerate,
  onClose,
  onCopyOnly,
  onCopyAndRecord,
}: FollowupDraftFormBodyProps) {
  return (
    <div className="form-grid" aria-busy={loading}>
      <div className="toolbar">
        {loading ? (
          <span
            className="fu-stage-hint"
            role="status"
            aria-live="polite"
            data-testid="followup-stage-hint"
            data-stage={stage.key}
          >
            <span className="fu-stage-spinner" aria-hidden="true" />
            <span key={stage.key} className="fu-stage-text">
              {stage.label}
            </span>
          </span>
        ) : (
          <span className="muted small">
            {source === 'ai' ? '已结合项目背景生成' : '已按对接人角色生成模板'}
          </span>
        )}
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={loading}
          onClick={onRegenerate}
        >
          重新生成
        </button>
      </div>

      {loading ? (
        <FollowupDraftSkeleton />
      ) : (
        <div className="fu-reveal" data-testid="followup-draft-content">
          <VoiceTextarea
            rows={4}
            value={draft}
            onChange={onDraftChange}
            projectId={projectId}
            placeholder="编辑催办消息，可直接发送…"
            aria-label="催办话术正文"
          />
        </div>
      )}

      <div className="form-row-2">
        <label className="field">
          <span>顺延下次跟进日（工作日）</span>
          <select
            className="select"
            value={snoozeWorkdays}
            onChange={(e) => onSnoozeWorkdaysChange(Number(e.target.value))}
          >
            <option value={1}>+1 个工作日</option>
            <option value={2}>+2 个工作日（默认）</option>
            <option value={3}>+3 个工作日</option>
            <option value={5}>+5 个工作日</option>
          </select>
        </label>
        <label className="toolbar-group small">
          <input
            type="checkbox"
            checked={appendProjectNote}
            onChange={(e) => onAppendProjectNoteChange(e.target.checked)}
          />
          <span>同时写入一条项目跟进记录（可整步撤销）</span>
        </label>
      </div>

      <div className="modal-foot fu-foot">
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        {loading ? (
          <div
            className="fu-skeleton-actions"
            data-testid="followup-actions-skeleton"
            aria-hidden="true"
          >
            <span className="fu-skeleton-btn fu-skeleton-btn-sm" />
            <span className="fu-skeleton-btn fu-skeleton-btn-primary" />
          </div>
        ) : (
          <div className="fu-reveal fu-foot-actions">
            <button
              type="button"
              className="btn"
              disabled={submitting || loading || !draft.trim()}
              onClick={onCopyOnly}
            >
              仅复制话术
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={submitting || loading || !draft.trim()}
              onClick={onCopyAndRecord}
            >
              {submitting ? '提交中…' : '已复制并记一次催办'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function FollowupDraftModal({ task, onClose }: FollowupDraftModalProps) {
  const { runAction, showToast } = useWorkbench();
  const [draft, setDraft] = useState('');
  const [source, setSource] = useState<'ai' | 'template'>('template');
  const [loading, setLoading] = useState(true);
  const [stage, setStage] = useState<FollowupDraftStageInfo>(() => getFollowupDraftStage(0));
  const [snoozeWorkdays, setSnoozeWorkdays] = useState(2);
  const [appendProjectNote, setAppendProjectNote] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const mountedRef = useRef(true);
  const requestControllerRef = useRef<FollowupDraftRequestController | null>(null);
  if (requestControllerRef.current === null) {
    requestControllerRef.current = new FollowupDraftRequestController();
  }
  const taskIdRef = useRef(task.id);

  const loadDraft = useCallback(async () => {
    const requestController = requestControllerRef.current;
    if (!requestController) return;
    await requestController.load({
      taskId: task.id,
      fetchDraft: (taskId, signal) =>
        apiFetch<FollowupDraftPayload>(`/api/followups/${encodeURIComponent(taskId)}/draft`, {
          method: 'POST',
          body: {},
          signal,
        }),
      onLoadingChange: (nextLoading) => {
        if (mountedRef.current) setLoading(nextLoading);
      },
      onSuccess: (res) => {
        if (!mountedRef.current) return;
        setDraft(res.draft || '');
        setSource(res.source === 'ai' ? 'ai' : 'template');
      },
      onError: (err) => {
        if (!mountedRef.current) return;
        showToast(err instanceof Error ? err.message : '生成催办话术失败，请重试', 'error');
      },
    });
  }, [showToast, task.id]);

  // Unmount: mark detached, abort the in-flight request and block late callbacks.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestControllerRef.current?.invalidate();
    };
  }, []);

  // Task switch: clear the previous task's draft so a failed refresh cannot leave stale copy actionable.
  useEffect(() => {
    if (taskIdRef.current === task.id) return;
    taskIdRef.current = task.id;
    setDraft('');
    setSource('template');
  }, [task.id]);

  useEffect(() => {
    void loadDraft();
    return () => {
      // Close, unmount or task switch: abort the previous draft request immediately.
      requestControllerRef.current?.invalidate();
    };
  }, [loadDraft]);

  // P2-2: gentle two-stage progress hint while waiting for the real Agent (typically 5–8s).
  useEffect(() => {
    if (!loading) return;
    const startedAt = Date.now();
    setStage(getFollowupDraftStage(0));
    const timer = window.setInterval(() => {
      setStage((prev) => {
        const next = getFollowupDraftStage(Date.now() - startedAt);
        return next.key === prev.key ? prev : next;
      });
    }, 250);
    return () => window.clearInterval(timer);
  }, [loading, task.id]);

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  const handleCopyOnly = async () => {
    const trimmed = draft.trim();
    if (!trimmed || submitting || loading) return;
    const ok = await copyText(trimmed);
    showToast(ok ? '已复制话术到剪贴板' : '复制失败，请手动复制', ok ? 'success' : 'error');
  };

  const handleCopyAndRecord = async () => {
    const trimmed = draft.trim();
    if (submitting || loading || !trimmed) return;
    setSubmitting(true);
    try {
      await copyText(trimmed);
      await runAction(
        'task.record_followup',
        {
          id: task.id,
          snoozeWorkdays,
          note: trimmed.slice(0, 200),
          appendProjectNote,
        },
        {
          baseVersion: task.version,
          toastMessage: `已复制话术并记录第 ${(task.follow_up_count ?? 0) + 1} 次催办`,
        }
      );
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="催办话术与跟进闭环">
      <div className="modal-card modal-card-wide">
        <div className="modal-head">
          <div>
            <h3 className="modal-title">催办话术 · {task.title}</h3>
            <p className="muted small">
              对接人：{task.wait_contact || task.waiting_for || '未指定'}（
              {ROLE_LABELS[task.wait_contact_role || 'other'] ?? '其他'}） · 已催{' '}
              {task.follow_up_count ?? 0} 次
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭催办弹窗">
            ✕
          </button>
        </div>

        <FollowupDraftFormBody
          loading={loading}
          stage={stage}
          draft={draft}
          source={source}
          submitting={submitting}
          snoozeWorkdays={snoozeWorkdays}
          appendProjectNote={appendProjectNote}
          projectId={task.project_id}
          onDraftChange={setDraft}
          onSnoozeWorkdaysChange={setSnoozeWorkdays}
          onAppendProjectNoteChange={setAppendProjectNote}
          onRegenerate={() => void loadDraft()}
          onClose={onClose}
          onCopyOnly={() => void handleCopyOnly()}
          onCopyAndRecord={() => void handleCopyAndRecord()}
        />
      </div>
    </div>
  );
}
