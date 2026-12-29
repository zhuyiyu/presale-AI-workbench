import React, { useEffect, useState } from 'react';
import { MarkdownView } from './MarkdownView';
import { splitHighlightSegments, type NewsHighlight, type NewsKnowledgeValue } from '../lib/news-highlights';
const DEFAULT_VAULT_NOTICE = '当前保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库。';
const LEVEL_LABELS: Record<string, string> = { high: '高', medium: '中', low: '低' };
export interface VaultSavedDraft { path: string; content: string; }
function withLineBreaks(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  text.split('\n').forEach((line, index) => {
    if (index > 0) nodes.push(<br key={`${keyPrefix}-br-${index}`} />);
    nodes.push(<React.Fragment key={`${keyPrefix}-ln-${index}`}>{line}</React.Fragment>);
  });
  return nodes;
}
export function HighlightedNewsText({ text, highlights, className = '' }: { text: string; highlights: readonly NewsHighlight[]; className?: string }) {
  const segments = splitHighlightSegments(text, highlights);
  return (
    <div className={`news-marked-text ${className}`.trim()}>
      {segments.map((segment, index) => segment.highlighted
        ? <mark key={`hl-${index}`} className="news-highlight">{withLineBreaks(segment.text, `h-${index}`)}</mark>
        : <React.Fragment key={`txt-${index}`}>{withLineBreaks(segment.text, `t-${index}`)}</React.Fragment>)}
    </div>
  );
}
export interface NewsHighlightsPanelProps {
  highlights: readonly NewsHighlight[]; text: string; note: string; saving: boolean; error: string;
  onTextChange: (value: string) => void; onNoteChange: (value: string) => void;
  onCapture: () => void; onSave: () => void; onDelete: (id: string) => void;
  notesDraft?: string; onNotesChange?: (value: string) => void; onSaveNotes?: () => void;
}
export function NewsHighlightsPanel({
  highlights, text, note, saving, error, onTextChange, onNoteChange, onCapture, onSave, onDelete,
  notesDraft, onNotesChange, onSaveNotes,
}: NewsHighlightsPanelProps) {
  return (
    <section className="card card-pad news-section news-highlights-section">
      <div className="news-section-head">
        <h2>摘录与批注</h2>
        <button type="button" className="btn small" onMouseDown={(e) => e.preventDefault()} onClick={onCapture}>摘录选中文本</button>
      </div>
      {onNotesChange && onSaveNotes ? (
        <form className="news-form news-notes-form" onSubmit={(e) => { e.preventDefault(); onSaveNotes(); }}>
          <label className="news-field-label" htmlFor="news-notes-input">个人批注</label>
          <textarea
            id="news-notes-input"
            className="textarea"
            rows={3}
            value={notesDraft ?? ''}
            onChange={(e) => onNotesChange(e.target.value)}
            placeholder="记录个人批注、思考或待跟进事项…"
            aria-label="阅读笔记"
          />
          <div className="news-form-actions">
            <button type="submit" className="btn small primary">保存笔记</button>
          </div>
        </form>
      ) : null}
      <p className="muted small news-capture-hint">可直接在「AI 概述」或正文中选中文字，再点击右上角「摘录选中文本」。</p>
      <form className="news-form news-highlight-form" onSubmit={(e) => { e.preventDefault(); onSave(); }}>
        <label className="news-field-label" htmlFor="news-highlight-text">摘录正文</label>
        <textarea id="news-highlight-text" className="textarea" rows={2} maxLength={2000} value={text} onChange={(e) => onTextChange(e.target.value)} placeholder="在正文中选中文字后点击“摘录选中文本”，或在此输入摘录…" />
        <label className="news-field-label" htmlFor="news-highlight-note">摘录批注（可选）</label>
        <input id="news-highlight-note" className="input" type="text" maxLength={2000} value={note} onChange={(e) => onNoteChange(e.target.value)} placeholder="补充这条摘录的要点…" />
        {error ? <div className="news-warning" role="alert">{error}</div> : null}
        <div className="news-form-actions"><button type="submit" className="btn small primary" disabled={saving || !text.trim()}>{saving ? '保存中…' : '保存摘录'}</button></div>
      </form>
      {highlights.length > 0 ? (
        <ul className="news-highlight-list">
          {highlights.map((highlight) => (
            <li key={highlight.id} className="news-highlight-item">
              <div className="news-highlight-text">{highlight.text}</div>
              {highlight.note ? <div className="muted small">批注：{highlight.note}</div> : null}
              <button type="button" className="btn small ghost" onClick={() => onDelete(highlight.id)}>删除摘录</button>
            </li>
          ))}
        </ul>
      ) : <p className="muted small">暂无摘录，可在概述或正文中划线或输入摘录保存。</p>}
    </section>
  );
}
export interface NewsKnowledgeArchiveProps {
  archived: boolean; vaultDraftPath: string; vaultSavedAt: string; knowledgeValue: NewsKnowledgeValue | null;
  valueBusy: boolean; valueError: string; savedLoading: boolean; savedError: string; savedDraft: VaultSavedDraft | null;
  onOpenVault: () => void; onViewSaved: () => void; onEvaluate: () => void;
}
export function NewsKnowledgeArchive({ archived, vaultDraftPath, vaultSavedAt, knowledgeValue, valueBusy, valueError, savedLoading, savedError, savedDraft, onOpenVault, onViewSaved, onEvaluate }: NewsKnowledgeArchiveProps) {
  return (
    <section className="card card-pad news-section news-vault-section" data-news-vault>
      <div className="news-section-head">
        <h2>知识归档</h2>
        {archived ? <span className="badge badge-success">已入库</span> : <span className="badge">未入库</span>}
      </div>
      <p className="muted small">收藏不会自动入库。确认草稿后保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库。</p>
      {archived && vaultDraftPath ? (
        <div className="news-success-note">
          <div>已存草稿路径：<code>{vaultDraftPath}</code></div>
          {vaultSavedAt ? <div className="muted small">保存时间：{vaultSavedAt.slice(0, 16).replace('T', ' ')}</div> : null}
          <div className="news-section-actions">
            <button type="button" className="btn small" disabled={savedLoading} onClick={onViewSaved}>{savedLoading ? '读取中…' : '查看已存草稿'}</button>
          </div>
        </div>
      ) : null}
      {savedError ? <div className="news-warning" role="alert">{savedError}</div> : null}
      {savedDraft ? (
        <div className="news-success-note">
          <div className="news-section-head"><strong>已存草稿内容</strong><span className="muted small">{savedDraft.path}</span></div>
          <pre className="news-saved-draft">{savedDraft.content}</pre>
        </div>
      ) : null}
      <div className="news-value-box">
        {knowledgeValue ? (
          <div className="news-value-result">
            <strong>长期知识价值：{LEVEL_LABELS[knowledgeValue.level] ?? knowledgeValue.level}</strong>
            <p>{knowledgeValue.reason}</p>
          </div>
        ) : <p className="muted small">可让 AI 评估本文的长期知识价值。</p>}
        {valueError ? <div className="news-warning" role="alert">{valueError}</div> : null}
        <button type="button" className="btn small ghost" disabled={valueBusy} onClick={onEvaluate}>{valueBusy ? '评估中…' : knowledgeValue ? '重新评估知识价值' : 'AI 评估知识价值'}</button>
      </div>
      <div className="news-section-actions">
        <button type="button" className="btn small" onClick={onOpenVault}>存入 Obsidian</button>
      </div>
    </section>
  );
}
export interface VaultDraftModalProps {
  draft: string; notice: string; saving: boolean; loading?: boolean; error: string;
  onDraftChange?: (value: string) => void;
  onConfirm: () => void; onCancel: () => void;
}
export function VaultDraftModal({ draft, notice, saving, loading = false, error, onDraftChange, onConfirm, onCancel }: VaultDraftModalProps) {
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (loading) setEditing(false);
  }, [loading]);

  return (
    <div className="news-modal-backdrop">
      <div className="news-modal" role="dialog" aria-modal="true" aria-labelledby="news-vault-modal-title">
        <div className="news-modal-head">
          <h2 id="news-vault-modal-title">存入知识库草稿</h2>
          <button type="button" className="btn small ghost" onClick={onCancel}>关闭</button>
        </div>
        <div className="news-notice">{notice || DEFAULT_VAULT_NOTICE}</div>
        {loading ? <p className="muted">正在生成笔记草稿…</p> : (
          <>
            <div className="news-modal-draft-head">
              <label className="news-modal-draft-label" htmlFor={editing ? 'news-vault-draft' : undefined}>
                待入库 Markdown 草稿
              </label>
              <button
                type="button"
                className="btn small ghost news-vault-mode-btn"
                aria-pressed={editing}
                onClick={() => setEditing((prev) => !prev)}
              >
                {editing ? '预览正文' : '编辑原文'}
              </button>
            </div>
            {editing ? (
              <textarea
                id="news-vault-draft"
                className="textarea"
                rows={12}
                readOnly={!onDraftChange}
                value={draft}
                onChange={onDraftChange ? (e) => onDraftChange(e.target.value) : undefined}
              />
            ) : (
              <div className="news-vault-preview-box" data-vault-preview="rich">
                <MarkdownView markdown={draft} className="news-vault-preview" emptyText="暂无草稿内容" />
              </div>
            )}
          </>
        )}
        {error ? <div className="news-warning" role="alert">{error}</div> : null}
        <div className="news-modal-actions">
          <button type="button" className="btn" onClick={onCancel}>取消</button>
          <button type="button" className="btn primary" disabled={saving || loading || !draft.trim()} onClick={onConfirm}>{saving ? '正在写入…' : '确认归档'}</button>
        </div>
      </div>
    </div>
  );
}
