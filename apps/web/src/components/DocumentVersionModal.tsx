import React, { useEffect, useRef, useState } from 'react';
import { DocumentConflictError, fetchProjectDocument, saveProjectDocument } from '../lib/api';
import {
  applySavedDocument,
  beginDocumentConflict,
  buildConflictSavePayload,
  cancelOverwriteConfirm,
  createDocumentEditorState,
  formatVersionLabel,
  formatVersionTime,
  loadVersionIntoDraft,
  markDraft,
  requestOverwriteConfirm,
  resolveConflictByAdoptingServer,
  syncDocumentHistory,
  toggleDocumentPreview,
  type DocumentEditorState,
} from '../lib/document-versions';
import { MarkdownView } from './MarkdownView';

type ToastTone = 'success' | 'error' | 'warning' | 'info';

export interface DocumentVersionModalViewProps {
  projectName: string;
  taskId?: string;
  taskTitle?: string;
  state: DocumentEditorState | null;
  loading: boolean;
  error: string;
  saving: boolean;
  onDraftChange: (value: string) => void;
  onTogglePreview: () => void;
  onSave: () => void;
  onLoadVersion: (version: number) => void;
  onAdoptServer: () => void;
  onMergeBoth: () => void;
  onRequestOverwrite: () => void;
  onCancelOverwrite: () => void;
  onConfirmOverwrite: () => void;
  onClose: () => void;
}

export function DocumentVersionModalView(props: DocumentVersionModalViewProps) {
  const { projectName, taskId, taskTitle, state, loading, error, saving } = props;
  const isTask = Boolean(taskId);
  const title = isTask ? '子任务 Markdown 文档 · 版本记录' : '项目 Markdown 文档 · 版本记录';
  const displayName = isTask ? taskTitle || '未命名子任务' : projectName || '未命名项目';
  const history = state?.history ?? [];

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={title}>
      <div className="modal-card modal-card-wide doc-modal-card">
        <div className="modal-head">
          <div>
            <h3 className="modal-title">{title}</h3>
            <div className="muted small">{isTask ? `子任务：${displayName}` : `项目：${displayName}`}</div>
          </div>
          <div className="toolbar-group">
            {state ? <span className="badge badge-muted tabular-nums">v{state.version}</span> : null}
            <button type="button" className="icon-btn" onClick={props.onClose} aria-label="关闭">✕</button>
          </div>
        </div>

        {loading ? <div className="empty-state"><strong>正在加载文档…</strong></div> : null}
        {error ? <div className="doc-alert doc-alert-danger">{error}</div> : null}

        {!loading && state ? (
          <div className="doc-layout">
            <div className="doc-main section-stack">
              {state.conflict ? (
                <div className="doc-alert doc-alert-warning doc-conflict">
                  <strong>检测到版本冲突，尚未覆盖服务器版本</strong>
                  <p className="muted small">你的本地修改尚未保存，系统没有覆盖服务器内容。请选择处理方式：</p>
                  <div className="conflict-grid">
                    <div className="conflict-col">
                      <h4>服务器版本（v{state.conflict.serverVersion}）</h4>
                      <pre className="doc-pre">{state.conflict.serverMarkdown || '（空）'}</pre>
                    </div>
                    <div className="conflict-col">
                      <h4>本地修改（基于 v{state.conflict.baseVersion}）</h4>
                      <pre className="doc-pre">{state.conflict.localDraft || '（空）'}</pre>
                    </div>
                  </div>
                  <div className="conflict-actions">
                    <button type="button" className="btn btn-primary" disabled={saving} onClick={props.onMergeBoth}>保留双方并保存</button>
                    <button type="button" className="btn" disabled={saving} onClick={props.onAdoptServer}>采用服务器版本</button>
                    <button type="button" className="btn" disabled={saving} onClick={props.onRequestOverwrite}>用本地覆盖服务器</button>
                  </div>
                  {state.pendingOverwriteConfirm ? (
                    <div className="doc-confirm" role="alertdialog" aria-label="确认用本地修改覆盖服务器">
                      <span>确认用本地修改覆盖服务器 v{state.conflict.serverVersion}？此操作会以本地修改生成新版本。</span>
                      <div className="toolbar-group">
                        <button type="button" className="btn btn-sm btn-danger" disabled={saving} onClick={props.onConfirmOverwrite}>确认覆盖</button>
                        <button type="button" className="btn btn-sm" disabled={saving} onClick={props.onCancelOverwrite}>取消</button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {state.localReplaced ? (
                <div className="doc-alert doc-alert-info">已采用服务器版本，本地修改已被替换（未产生新版本）。</div>
              ) : null}
              {state.unsavedNotice ? (
                <div className="doc-alert doc-alert-info">当前为未保存草稿，需手动点击「保存新版本」才会生成新版本。</div>
              ) : null}

              <div className="doc-toolbar">
                <div className="toolbar-group">
                  <button type="button" className="btn btn-sm" onClick={props.onTogglePreview}>{state.preview ? '返回编辑' : '预览 Markdown'}</button>
                  <button type="button" className="btn btn-sm btn-primary" disabled={saving || Boolean(state.conflict)} onClick={props.onSave}>
                    {saving ? '保存中…' : '保存新版本'}
                  </button>
                </div>
                <span className="muted small">当前服务器版本 v{state.version}</span>
              </div>

              {state.preview ? (
                <MarkdownView markdown={state.draft} emptyText="（空）" />
              ) : (
                <textarea
                  className="textarea doc-textarea"
                  rows={12}
                  spellCheck={false}
                  value={state.draft}
                  onChange={(e) => props.onDraftChange(e.target.value)}
                  placeholder="支持 Markdown 标题、表格与清单…"
                />
              )}
            </div>

            <aside className="doc-history">
              <h3>版本历史</h3>
              {history.length === 0 ? (
                <p className="muted small">尚无历史版本，保存后会生成 v1。</p>
              ) : (
                history.map((item) => (
                  <div className="history-item" key={item.version}>
                    <div className="history-head">
                      <strong>{formatVersionLabel(item.version)}</strong>
                      <span className="muted small">{formatVersionTime(item.created_at)}</span>
                      <button type="button" className="btn btn-sm btn-ghost" disabled={saving} onClick={() => props.onLoadVersion(item.version)}>载入编辑区</button>
                    </div>
                    <details>
                      <summary>查看内容</summary>
                      <pre className="doc-pre">{item.markdown || '（空）'}</pre>
                    </details>
                  </div>
                ))
              )}
            </aside>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export interface DocumentVersionModalProps {
  projectId: string;
  projectName: string;
  taskId?: string;
  taskTitle?: string;
  onClose: () => void;
  onToast?: (message: string, tone?: ToastTone) => void;
}

export function DocumentVersionModal({
  projectId,
  projectName,
  taskId,
  taskTitle,
  onClose,
  onToast,
}: DocumentVersionModalProps) {
  const [state, setState] = useState<DocumentEditorState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const activeRef = useRef(true);

  useEffect(() => {
    let active = true;
    activeRef.current = true;
    setLoading(true);
    setError('');
    setState(null);
    void fetchProjectDocument(projectId, taskId)
      .then((doc) => {
        if (!active) return;
        setState(
          createDocumentEditorState({
            projectId,
            taskId: taskId ?? '',
            document: { version: doc.version, markdown: doc.markdown },
            history: doc.history ?? [],
          })
        );
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(`加载文档失败：${err instanceof Error ? err.message : String(err)}`);
        setLoading(false);
      });
    return () => { active = false; activeRef.current = false; };
  }, [projectId, taskId]);

  const toast = (message: string, tone: ToastTone = 'info') => onToast?.(message, tone);
  const target = { projectId, ...(taskId ? { taskId } : {}) };

  const saveConflictChoice = async (mode: 'merge' | 'overwrite', snapshot: DocumentEditorState) => {
    if (!snapshot.conflict || saving) return;
    const submittedDraft = snapshot.draft;
    const payload = buildConflictSavePayload(snapshot.conflict, target, mode);
    setSaving(true);
    setError('');
    try {
      const res = await saveProjectDocument(payload);
      setState((prev) => (prev ? applySavedDocument(prev, res.document, res.history, submittedDraft) : prev));
      toast(
        mode === 'merge'
          ? `已保留双方内容并保存为 ${formatVersionLabel(res.document.version)}`
          : `已用本地修改覆盖服务器并保存为 ${formatVersionLabel(res.document.version)}`,
        'success'
      );
    } catch (err: unknown) {
      if (err instanceof DocumentConflictError) {
        setState((prev) => {
          if (!prev) return prev;
          const nextBase = prev.draft === submittedDraft ? { ...prev, draft: payload.markdown } : prev;
          return beginDocumentConflict(nextBase, err.serverDocument);
        });
        toast('检测到版本冲突，尚未覆盖服务器版本', 'warning');
      } else {
        const message = `保存文档失败：${err instanceof Error ? err.message : String(err)}`;
        setError(message);
        toast(message, 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const saveNewDraft = async () => {
    if (!state || saving || state.conflict) return;
    const submittedDraft = state.draft;
    setSaving(true);
    setError('');
    try {
      const res = await saveProjectDocument({
        projectId,
        ...(taskId ? { taskId } : {}),
        markdown: submittedDraft,
        baseVersion: state.version,
      });
      setState((prev) => (prev ? applySavedDocument(prev, res.document, res.history, submittedDraft) : prev));
      toast(`文档已保存为 ${formatVersionLabel(res.document.version)}`, 'success');
    } catch (err: unknown) {
      if (err instanceof DocumentConflictError) {
        setState((prev) => (prev ? beginDocumentConflict(prev, err.serverDocument) : prev));
        toast('检测到版本冲突，尚未覆盖服务器版本', 'warning');
      } else {
        const message = `保存文档失败：${err instanceof Error ? err.message : String(err)}`;
        setError(message);
        toast(message, 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <DocumentVersionModalView
      projectName={projectName}
      taskId={taskId}
      taskTitle={taskTitle}
      state={state}
      loading={loading}
      error={error}
      saving={saving}
      onDraftChange={(value) => setState((prev) => (prev ? markDraft(prev, value) : prev))}
      onTogglePreview={() => setState((prev) => (prev ? toggleDocumentPreview(prev) : prev))}
      onSave={() => void saveNewDraft()}
      onLoadVersion={(version) => {
        if (saving) return;
        setState((prev) => (prev ? loadVersionIntoDraft(prev, version) : prev));
        toast(`已载入 v${version} 到编辑区（未保存草稿，点击「保存新版本」才会生成新版本）`, 'info');
      }}
      onAdoptServer={() => {
        if (!state?.conflict || saving) return;
        const { serverVersion, serverMarkdown } = state.conflict;
        setState((prev) => {
          if (!prev?.conflict) return prev;
          const nextHistory = [
            { version: serverVersion, markdown: serverMarkdown, created_at: '' },
            ...prev.history.filter((item) => item.version !== serverVersion),
          ];
          return resolveConflictByAdoptingServer(prev, nextHistory);
        });
        toast('已采用服务器版本，本地修改已被替换（未产生新版本）', 'info');
        void fetchProjectDocument(projectId, taskId)
          .then((doc) => {
            if (!activeRef.current) return;
            setState((prev) => (prev ? syncDocumentHistory(prev, doc.history ?? []) : prev));
          })
          .catch(() => {});
      }}
      onMergeBoth={() => state && void saveConflictChoice('merge', state)}
      onRequestOverwrite={() => setState((prev) => (prev ? requestOverwriteConfirm(prev) : prev))}
      onCancelOverwrite={() => setState((prev) => (prev ? cancelOverwriteConfirm(prev) : prev))}
      onConfirmOverwrite={() => state && void saveConflictChoice('overwrite', state)}
      onClose={onClose}
    />
  );
}
