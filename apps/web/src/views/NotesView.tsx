import React, { useMemo, useState } from 'react';
import { QuotableText } from '../components/QuotableText';
import { VoiceTextarea } from '../components/VoiceInput';
import type { NoteItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

const NOTE_CATEGORIES = ['客户沟通', '会议结论', '需求变更', '厂商反馈', '其他'];

function projDotClass(projectId: string | null | undefined): string {
  if (!projectId) return 'proj-dot';
  let h = 0;
  for (let i = 0; i < projectId.length; i += 1) h = (h * 31 + projectId.charCodeAt(i)) >>> 0;
  return `proj-dot proj-dot-${h % 5}`;
}

export function NotesView() {
  const {
    projects,
    notes,
    highlightedId,
    runAction,
    setActiveView,
    setSelectedProjectId,
    setAssistantOpen,
    setAssistantAutoSend,
    showToast,
  } = useWorkbench();

  const [content, setContent] = useState('');
  const [category, setCategory] = useState(NOTE_CATEGORIES[0]!);
  const [projectId, setProjectId] = useState('');

  // Filter bar
  const [searchQuery, setSearchQuery] = useState('');
  const [filterProject, setFilterProject] = useState('');
  const [filterCat, setFilterCat] = useState('');

  // Inline editing state
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editCategory, setEditCategory] = useState(NOTE_CATEGORIES[0]!);
  const [editProjectId, setEditProjectId] = useState('');

  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const hasNonEmptySelection = () => {
    const sel = window.getSelection();
    return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
  };

  /** V2.5 exact 5 categories; keep legacy category strings reachable in filters. */
  const filterCategories = useMemo(() => {
    const set = new Set<string>(NOTE_CATEGORIES);
    for (const n of notes) {
      if (n.category) set.add(n.category);
    }
    return [...set];
  }, [notes]);

  const visibleNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return notes
      .filter((n) => {
        if (filterProject && n.project_id !== filterProject) return false;
        if (filterCat && n.category !== filterCat) return false;
        if (q) {
          const projName = (n.project_id ? projectMap.get(n.project_id) : '') ?? '';
          const hay = `${n.content} ${n.category} ${projName}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  }, [notes, searchQuery, filterProject, filterCat, projectMap]);

  const dateGroups = useMemo(() => {
    const groups = new Map<string, NoteItem[]>();
    for (const n of visibleNotes) {
      const day = n.created_at ? n.created_at.slice(0, 10) : '未知日期';
      const list = groups.get(day) ?? [];
      list.push(n);
      groups.set(day, list);
    }
    return [...groups.entries()];
  }, [visibleNotes]);

  const submitNote = async () => {
    if (!content.trim()) return;
    await runAction(
      'note.create',
      {
        content: content.trim(),
        category,
        projectId: projectId || null,
      },
      { toastMessage: '已保存随手记' }
    );
    setContent('');
  };

  const openProject = (id: string) => {
    setSelectedProjectId(id);
    setActiveView('projects');
  };

  const renderNote = (n: NoteItem) => {
    const isEditing = editingNoteId === n.id;
    const proj = n.project_id ? projectById.get(n.project_id) : undefined;
    const projName = n.project_id ? projectMap.get(n.project_id) : '';
    const time = n.created_at ? n.created_at.slice(11, 16) : '';
    return (
      <article
        key={n.id}
        data-entity-id={n.id}
        data-quote-boundary="true"
        className={`note-card${highlightedId === n.id ? ' pulse-highlight' : ''}`}
      >
        {isEditing ? (
          <div className="form-grid">
            <VoiceTextarea
              rows={3}
              value={editContent}
              onChange={setEditContent}
              projectId={editProjectId || null}
              aria-label="编辑随手记内容"
              autoFocus
            />
            <div className="inline-row-form">
              <select
                className="select select-sm"
                value={editCategory}
                onChange={(e) => setEditCategory(e.target.value)}
                aria-label="编辑分类"
              >
                {NOTE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
                {!NOTE_CATEGORIES.includes(editCategory) ? (
                  <option value={editCategory}>{editCategory}</option>
                ) : null}
              </select>
              <select
                className="select select-sm grow"
                value={editProjectId}
                onChange={(e) => setEditProjectId(e.target.value)}
                aria-label="编辑关联项目"
              >
                <option value="">不关联特定项目</option>
                {projects
                  .filter((p) => p.status !== 'archived' || p.id === n.project_id)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
              <button
                type="button"
                className="btn small primary"
                onClick={async () => {
                  if (!editContent.trim()) return;
                  await runAction(
                    'note.update',
                    {
                      id: n.id,
                      content: editContent.trim(),
                      category: editCategory,
                      projectId: editProjectId || null,
                    },
                    { baseVersion: n.version, toastMessage: '随手记已更新' }
                  );
                  setEditingNoteId(null);
                }}
              >
                保存
              </button>
              <button type="button" className="btn small" onClick={() => setEditingNoteId(null)}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="note-head toolbar-group">
              {time ? <span className="note-time muted small">{time}</span> : null}
              <span className="note-cat-tag">{n.category || '其他'}</span>
              {n.project_id && projName ? (
                <button
                  type="button"
                  className="task-proj-ref"
                  data-quote-boundary="true"
                  title={`打开项目：${projName}`}
                  onClick={() => {
                    if (hasNonEmptySelection()) return;
                    openProject(n.project_id as string);
                  }}
                >
                  <i className={projDotClass(n.project_id)} aria-hidden="true" />
                  {proj ? (
                    <QuotableText
                      className="select-text"
                      entityType="project"
                      entityId={proj.id}
                      projectId={proj.id}
                      field="name"
                      version={proj.version}
                    >
                      {projName}
                    </QuotableText>
                  ) : (
                    <span>{projName}</span>
                  )}
                </button>
              ) : (
                <span className="muted small">{n.project_id ? projName || '未命名项目' : '常规笔记'}</span>
              )}
              <span className="spacer" aria-hidden="true" />
              <div className="note-actions toolbar-group">
                <button
                  type="button"
                  className="btn small ghost task-ai-btn"
                  title="让右侧个人 Agent 提炼或改写这条随手记"
                  onClick={() => {
                    setAssistantOpen(true);
                    setAssistantAutoSend(`请帮我梳理这条随手记并提炼可执行待办：\n${n.content}`);
                    showToast('已交给右侧助手处理');
                  }}
                >
                  问 AI
                </button>
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() => {
                    setEditingNoteId(n.id);
                    setEditContent(n.content);
                    setEditCategory(n.category || NOTE_CATEGORIES[0]!);
                    setEditProjectId(n.project_id ?? '');
                  }}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() =>
                    void runAction(
                      'note.delete',
                      { id: n.id },
                      { baseVersion: n.version, toastMessage: '已删除随手记' }
                    )
                  }
                >
                  删除
                </button>
              </div>
            </div>
            <QuotableText
              as="div"
              className="note-text note-stream-body"
              entityType="note"
              entityId={n.id}
              projectId={n.project_id ?? null}
              field="content"
              version={n.version}
            >
              {n.content}
            </QuotableText>
          </>
        )}
      </article>
    );
  };

  return (
    <div className="notes-shell settings-page section-stack">
      <section className="card card-pad note-form-card" aria-label="快速记录">
        <div className="note-composer-head card-head">
          <h2>快速记录</h2>
          <span className="muted small">
            <span className="note-kbd-hint">Ctrl/⌘ + Enter 保存 · </span>仅保存在工作台
          </span>
        </div>
        <form
          className="note-composer-form form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void submitNote();
          }}
        >
          <VoiceTextarea
            className="note-composer-textarea"
            name="text"
            rows={4}
            value={content}
            onChange={setContent}
            projectId={projectId || null}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void submitNote();
              }
            }}
            placeholder="记下刚确认的要点或会议结论…"
            aria-label="新增随手记"
            required
          />
          <div className="note-composer-bar toolbar">
            <div className="note-composer-selects toolbar-group">
              <select
                className="select"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                aria-label="关联项目"
              >
                <option value="">不关联特定项目</option>
                {projects
                  .filter((p) => p.status !== 'archived')
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
              <select
                className="select"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                aria-label="类型"
              >
                {NOTE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <button type="submit" className="btn primary">
              保存随手记
            </button>
          </div>
        </form>
      </section>

      <div className="toolbar notes-toolbar filter-bar-6">
        <div className="search-input-wrap">
          <input
            id="note-search"
            className="input"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索随手记内容…"
            aria-label="搜索随手记"
          />
        </div>
        <select
          className="select"
          value={filterProject}
          onChange={(e) => setFilterProject(e.target.value)}
          aria-label="按项目筛选随手记"
        >
          <option value="">全部项目</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select
          className="select"
          value={filterCat}
          onChange={(e) => setFilterCat(e.target.value)}
          aria-label="按类型筛选随手记"
        >
          <option value="">全部类型</option>
          {filterCategories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <span className="mono-count">{visibleNotes.length} 条</span>
      </div>

      {dateGroups.length === 0 ? (
        <div className="empty-state">
          <strong>{notes.length ? '没有符合条件的随手记' : '还没有随手记'}</strong>
        </div>
      ) : (
        <div className="note-list section-stack">
          {dateGroups.map(([day, list]) => (
            <div key={day} className="note-day note-date-group">
              <div className="note-date-head">
                <span>{day}</span>
                <span className="mono-count">{String(list.length).padStart(2, '0')}</span>
              </div>
              <div className="note-day-items section-stack">{list.map(renderNote)}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
