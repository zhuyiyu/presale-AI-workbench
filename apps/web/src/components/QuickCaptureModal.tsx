import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { CaptureItem } from '@workbench/shared';
import { apiFetch } from '../lib/api';
import { useWorkbench } from '../store/useWorkbenchStore';
import { VoiceTextarea } from './VoiceInput';

interface QuickCaptureModalProps {
  onClose: () => void;
}

interface CaptureAttachment {
  name: string;
  mime: string;
  previewUrl: string;
}

export function QuickCaptureModal({ onClose }: QuickCaptureModalProps) {
  const {
    runAction,
    refreshSlice,
    refreshPendingCaptureCount,
    setAssistantOpen,
    setAssistantFocusRound,
    showToast,
    getAccountSession,
  } = useWorkbench();
  const [content, setContent] = useState('');
  const [attachments, setAttachments] = useState<CaptureAttachment[]>([]);
  const [captures, setCaptures] = useState<CaptureItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [triaging, setTriaging] = useState(false);
  const mountedRef = useRef(true);
  const mountSessionRef = useRef(getAccountSession());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isSessionCurrent = useCallback((expected: { generation: number; userId: string | null }) => {
    if (!mountedRef.current) return false;
    const cur = getAccountSession();
    return cur.generation === expected.generation && cur.userId === expected.userId;
  }, [getAccountSession]);

  const loadCaptures = useCallback(async () => {
    const startSession = mountSessionRef.current;
    if (!isSessionCurrent(startSession)) return;
    setLoading(true);
    try {
      const res = await apiFetch<{ captures: CaptureItem[]; pendingCount: number }>(
        '/api/captures?status=pending&limit=30'
      );
      if (!isSessionCurrent(startSession)) return;
      setCaptures(res.captures ?? []);
    } catch {
      // keep existing
    } finally {
      if (isSessionCurrent(startSession)) setLoading(false);
    }
  }, [isSessionCurrent]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || saving || triaging) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving, triaging]);

  useEffect(() => {
    void loadCaptures();
  }, [loadCaptures]);

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const startSession = mountSessionRef.current;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || !item.type.startsWith('image/')) continue;
      const file = item.getAsFile();
      if (!file || file.size > 2 * 1024 * 1024) continue;
      e.preventDefault();
      const reader = new FileReader();
      reader.onload = () => {
        if (!isSessionCurrent(startSession)) return;
        const previewUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!previewUrl) return;
        setAttachments((prev) =>
          prev.length >= 3
            ? prev
            : [...prev, { name: file.name || `截图-${Date.now()}.png`, mime: file.type, previewUrl }]
        );
      };
      reader.readAsDataURL(file);
    }
  };

  const submitCapture = async (overrideText?: string) => {
    const text = (overrideText ?? content).trim();
    if (!text || saving) return;
    const startSession = mountSessionRef.current;
    if (!isSessionCurrent(startSession)) return;
    setSaving(true);
    try {
      await runAction(
        'capture.create',
        {
          content: text,
          source: 'web',
          attachments: attachments.map((a) => ({ name: a.name, mime: a.mime })),
        },
        { toastMessage: '已存入闪念' }
      );
      if (!isSessionCurrent(startSession)) return;
      setContent('');
      setAttachments([]);
      await loadCaptures();
    } finally {
      if (isSessionCurrent(startSession)) setSaving(false);
    }
  };

  const handleTriageAll = async () => {
    if (triaging || captures.length === 0) return;
    const startSession = mountSessionRef.current;
    if (!isSessionCurrent(startSession)) return;
    setTriaging(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        triagedCount: number;
        suggestions: Array<{ id?: string; source?: { roundId?: string | null } | null }>;
      }>('/api/captures/triage', {
        method: 'POST',
        body: { limit: 10 },
      });
      if (!isSessionCurrent(startSession)) return;
      await Promise.all([
        loadCaptures(),
        refreshPendingCaptureCount(),
        refreshSlice('inbox'),
      ]);
      if (!isSessionCurrent(startSession)) return;
      showToast(`已整理 ${res.triagedCount} 条闪念为待确认建议`);
      if (res.suggestions.length > 0) {
        const suggestionIds = res.suggestions
          .map((s) => s.id)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
        const focusRoundId =
          res.suggestions
            .map((s) => (typeof s.source?.roundId === 'string' ? s.source.roundId.trim() : ''))
            .find(Boolean) ?? '';
        setAssistantOpen(true);
        setAssistantFocusRound({
          roundId: focusRoundId || (suggestionIds.length > 0 ? `capture_triage:${suggestionIds[0]}` : null),
          via: 'smart_schedule',
          ids: suggestionIds,
          notice: `已从闪念整理 ${res.triagedCount} 条建议`,
          nonce: Date.now(),
        });
      }
    } catch (err) {
      if (!isSessionCurrent(startSession)) return;
      showToast(err instanceof Error ? err.message : '闪念整理失败，请重试', 'error');
    } finally {
      if (isSessionCurrent(startSession)) setTriaging(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="闪念">
      <div className="modal-card v31-modal-lg v31-capture-modal">
        <div className="modal-head v31-capture-head">
          <div>
            <h3 className="modal-title">闪念</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭闪念">
            ✕
          </button>
        </div>

        <div className="v31-modal-scroll v31-capture-body">
          <form
            className="form-grid v31-capture-composer-card"
            onSubmit={(e) => {
              e.preventDefault();
              void submitCapture();
            }}
          >
            <VoiceTextarea
              rows={3}
              value={content}
              onChange={setContent}
              voiceMode="capture"
              onAutoSubmit={(nextVal) => void submitCapture(nextVal)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void submitCapture();
                }
              }}
              placeholder="记下灵感、消息或待确认事项…"
              aria-label="闪念输入框"
              autoFocus
              footerLeft={
                <span className="muted small">
                  <span className="v31-kbd-only">Ctrl/⌘+Enter 保存 · </span>可贴图或口述
                </span>
              }
              footerRight={
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={saving || !content.trim()}
                >
                  {saving ? '保存中…' : '保存闪念'}
                </button>
              }
            />

            {attachments.length > 0 ? (
              <div className="v31-capture-attach-preview">
                {attachments.map((att, idx) => (
                  <div key={`${att.name}-${idx}`} className="toolbar-group">
                    <img src={att.previewUrl} alt={att.name} className="v31-capture-thumb" />
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      移除
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </form>

          <div className="card-head v31-capture-section-head">
            <div className="toolbar-group">
              <strong>待整理闪念</strong>
              <span className="v31-count-pill">{captures.length}</span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={triaging || captures.length === 0}
              onClick={() => void handleTriageAll()}
            >
              {triaging ? '整理中…' : '一键整理进建议箱'}
            </button>
          </div>

          {loading ? (
            <div className="muted small">正在读取闪念…</div>
          ) : captures.length === 0 ? (
            <div className="empty-state">
              <strong>暂无待整理闪念</strong>
            </div>
          ) : (
            <div className="v31-capture-list">
              {captures.map((cap) => (
                <div key={cap.id} className="v31-capture-item">
                  <div className="v31-capture-item-body">
                    <div className="v31-capture-content">{cap.content}</div>
                    <div className="v31-capture-meta">
                      来源：{cap.source} · {cap.createdAt.slice(0, 16).replace('T', ' ')}
                    </div>
                  </div>
                  <div className="toolbar-group v31-capture-item-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={async () => {
                        await runAction(
                          'capture.update_status',
                          { id: cap.id, status: 'archived' },
                          { baseVersion: cap.version, toastMessage: '已归档闪念' }
                        );
                        await loadCaptures();
                      }}
                    >
                      归档
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={async () => {
                        await runAction(
                          'capture.delete',
                          { id: cap.id },
                          { baseVersion: cap.version, toastMessage: '已删除捕获' }
                        );
                        await loadCaptures();
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
