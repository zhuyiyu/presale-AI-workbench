import React, { useEffect, useMemo, useRef, useState } from 'react';
import { DocumentVersionModal } from '../components/DocumentVersionModal';
import { FollowupDraftModal } from '../components/FollowupDraftModal';
import { TaskEditModal } from '../components/TaskEditModal';
import { addDaysYmdLocal, todayYmdLocal } from '../lib/api';
import { quoteBodyAttrs } from '../lib/selection-quote';
import { resolveWidgetWeekRange } from '../lib/widget-weekly-todos';
import type { ProjectItem, TaskItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

const PRIORITY_RANK: Record<string, number> = { 高: 0, 中: 1, 低: 2 };

function useSelectionDragGuard(): () => boolean {
  const dragRef = useRef(false);
  const downRef = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      downRef.current = { x: e.clientX, y: e.clientY };
      dragRef.current = false;
    };
    const onUp = (e: MouseEvent) => {
      const start = downRef.current;
      downRef.current = null;
      if (!start) return;
      const moved = Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4;
      const sel = window.getSelection();
      dragRef.current = moved && Boolean(sel && sel.rangeCount > 0 && !sel.isCollapsed && sel.toString().trim());
      if (dragRef.current) window.setTimeout(() => { dragRef.current = false; }, 250);
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('mouseup', onUp, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('mouseup', onUp, true);
    };
  }, []);
  return () => dragRef.current;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pdotClass(projectId: string | null | undefined): string {
  if (!projectId) return 'pdot-none';
  let hash = 0;
  for (let i = 0; i < projectId.length; i += 1) {
    hash = ((hash << 5) - hash + projectId.charCodeAt(i)) | 0;
  }
  return `pdot-${Math.abs(hash) % 6}`;
}

function ymdToUtc(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
}

/** a - b in whole days. */
function diffDays(a: string, b: string): number {
  return Math.round((ymdToUtc(a) - ymdToUtc(b)) / 86400000);
}

/** 「本周内」时间分桶：严格为明天起至当周周日（含周日，周一至周日口径）。 */
export function taskTimeBucketKey(u: string, today: string): 'overdue' | 'today' | 'week' | 'later' {
  const diff = diffDays(u, today);
  if (diff < 0) return 'overdue';
  if (diff === 0) return 'today';
  return u.slice(0, 10) <= resolveWidgetWeekRange(today).endYmd ? 'week' : 'later';
}

function shortDate(value: string, today: string): string {
  const k = (value || '').slice(0, 10);
  if (!k) return '—';
  return k.slice(0, 4) === today.slice(0, 4) ? k.slice(5) : k;
}

function taskDue(t: TaskItem): string {
  return (t.due_date || '').trim();
}

function taskFollowUp(t: TaskItem): string {
  return (t.follow_up_date || '').trim();
}

function taskScheduled(t: TaskItem): string {
  return (t.scheduled_date || '').trim();
}

function earliestDate(...dates: string[]): string {
  return dates.filter(Boolean).sort()[0] || '';
}

function taskUrgencyDate(t: TaskItem): string {
  if (t.status === 'waiting') {
    return earliestDate(taskFollowUp(t), taskDue(t), taskScheduled(t));
  }
  return taskDue(t) || taskScheduled(t) || taskFollowUp(t);
}

function waitingUrgencyDate(t: TaskItem): string {
  return earliestDate(taskFollowUp(t), taskDue(t), taskScheduled(t));
}

function compareTasksByUrgency(a: TaskItem, b: TaskItem, mode: 'all' | 'waiting'): number {
  const ad = mode === 'waiting' ? waitingUrgencyDate(a) : taskUrgencyDate(a);
  const bd = mode === 'waiting' ? waitingUrgencyDate(b) : taskUrgencyDate(b);
  if (ad && !bd) return -1;
  if (!ad && bd) return 1;
  if (ad && bd && ad !== bd) return ad < bd ? -1 : 1;
  const ap = PRIORITY_RANK[a.priority] ?? 9;
  const bp = PRIORITY_RANK[b.priority] ?? 9;
  if (ap !== bp) return ap - bp;
  return (a.title || '').localeCompare(b.title || '', 'zh-Hans-CN');
}

function formatUrgencyDateMeta(task: TaskItem, today: string): { text: string; cls: string } {
  const key = taskUrgencyDate(task);
  if (!key) return { text: '—', cls: 'is-empty' };
  const diff = diffDays(key, today);
  if (diff < 0) return { text: `逾 ${Math.abs(diff)} 天`, cls: 'is-overdue' };
  if (diff === 0) return { text: `${shortDate(key, today)} · 今天`, cls: 'is-today' };
  if (diff <= 7) return { text: `${shortDate(key, today)} · ${diff}天后`, cls: 'is-soon' };
  return { text: shortDate(key, today), cls: '' };
}

function formatFollowUpBadge(
  task: TaskItem,
  today: string,
  done: boolean
): { text: string; overdue: boolean } | null {
  if (done) return null;
  const follow = taskFollowUp(task);
  const count = task.follow_up_count ?? 0;
  if (task.status === 'waiting') {
    if (follow && follow < today) {
      return { text: `待催办${count > 0 ? ` · 已催 ${count} 次` : ''}`, overdue: true };
    }
    if (follow === today) {
      return { text: `今日待催${count > 0 ? ` · 已催 ${count} 次` : ''}`, overdue: false };
    }
    if (follow && follow > today) {
      return { text: `待跟进${count > 0 ? ` · 已催 ${count} 次` : ''}`, overdue: false };
    }
    if (count > 0) return { text: `已催 ${count} 次`, overdue: false };
    return null;
  }
  if (follow && follow === taskUrgencyDate(task)) {
    return { text: `待跟进${count > 0 ? ` · 已催 ${count} 次` : ''}`, overdue: false };
  }
  return null;
}


function CreateTaskModal({
  projects,
  onClose,
}: {
  projects: ProjectItem[];
  onClose: () => void;
}) {
  const { runAction } = useWorkbench();
  const [title, setTitle] = useState('');
  const [projectId, setProjectId] = useState('');
  const [priority, setPriority] = useState('中');
  const [dueDate, setDueDate] = useState('');
  const [followUpDate, setFollowUpDate] = useState('');
  const [status, setStatus] = useState('todo');
  const [waitingFor, setWaitingFor] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      await runAction(
        'task.create',
        {
          title: title.trim(),
          projectId: projectId || null,
          priority,
          dueDate,
          followUpDate,
          status,
          waitingFor: status === 'waiting' ? waitingFor.trim() : '',
          note,
        },
        { toastMessage: '已新建任务' }
      );
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新增任务">
      <div className="modal-card modal-card-flex">
        <div className="modal-head">
          <h3 className="modal-title">新增任务</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <form className="modal-form" onSubmit={submit}>
          <div className="modal-body form-grid">
          <div>
            <label className="field-label" htmlFor="ct-title">
              任务标题
            </label>
            <input
              id="ct-title"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="要做的事…"
              required
              autoFocus
            />
          </div>
          <div className="form-row-2">
            <div>
              <label className="field-label" htmlFor="ct-project">
                所属项目
              </label>
              <select
                id="ct-project"
                className="select"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
              >
                <option value="">不关联项目</option>
                {projects
                  .filter((p) => p.status !== 'archived')
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="ct-priority">
                优先级
              </label>
              <select
                id="ct-priority"
                className="select"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              >
                <option value="高">高</option>
                <option value="中">中</option>
                <option value="低">低</option>
              </select>
            </div>
          </div>
          <div className="form-row-3">
            <div>
              <label className="field-label" htmlFor="ct-due">
                截止日期
              </label>
              <input
                id="ct-due"
                className="input tabular-nums"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="ct-follow">
                跟进日期
              </label>
              <input
                id="ct-follow"
                className="input tabular-nums"
                type="date"
                value={followUpDate}
                onChange={(e) => setFollowUpDate(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="ct-status">
                状态
              </label>
              <select
                id="ct-status"
                className="select"
                value={status}
                onChange={(e) => setStatus(e.target.value)}
              >
                <option value="todo">待办</option>
                <option value="waiting">等待中</option>
              </select>
            </div>
          </div>
          {status === 'waiting' ? (
            <div>
              <label className="field-label" htmlFor="ct-waiting">
                等待对象
              </label>
              <input
                id="ct-waiting"
                className="input"
                value={waitingFor}
                onChange={(e) => setWaitingFor(e.target.value)}
                placeholder="如：客户王工"
              />
            </div>
          ) : null}
          <div>
            <label className="field-label" htmlFor="ct-note">
              备注
            </label>
            <textarea
              id="ct-note"
              className="textarea"
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="选填"
            />
          </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              确认新增
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface TaskMoreMenuItem {
  key: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

function TaskMoreMenu({
  taskId,
  taskTitle,
  open,
  items,
  onOpenChange,
}: {
  taskId: string;
  taskTitle: string;
  open: boolean;
  items: TaskMoreMenuItem[];
  onOpenChange: (nextOpen: boolean) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<'first' | 'last' | null>(null);
  const menuId = `task-more-menu-${taskId}`;

  useEffect(() => {
    if (!open) return;
    const focusTarget = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (focusTarget && menuRef.current) {
      const buttons = [...menuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      const target = focusTarget === 'last' ? buttons[buttons.length - 1] : buttons[0];
      target?.focus();
    }
    const onPointerDown = (e: PointerEvent) => {
      if (hostRef.current && !hostRef.current.contains(e.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onOpenChange]);

  const onTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      if (!open) {
        e.preventDefault();
        pendingFocusRef.current = 'first';
        onOpenChange(true);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
        first?.focus();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        pendingFocusRef.current = 'last';
        onOpenChange(true);
      } else {
        const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
        buttons[buttons.length - 1]?.focus();
      }
    }
  };

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[(idx + 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (e.key === 'Tab') {
      onOpenChange(false);
    }
  };

  if (items.length === 0) return null;

  return (
    <div ref={hostRef} className="task-more-host">
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-sm btn-ghost task-more-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`更多操作：${taskTitle}`}
        onClick={() => onOpenChange(!open)}
        onKeyDown={onTriggerKeyDown}
      >
        更多
      </button>
      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={`${taskTitle} 更多操作`}
          className="task-more-menu"
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className={`task-more-item${item.danger ? ' is-danger' : ''}`}
              onClick={() => {
                onOpenChange(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function TasksView() {
  const {
    projects,
    tasks,
    highlightedId,
    globalModal,
    setGlobalModal,
    runAction,
    showToast,
    setActiveView,
    setSelectedProjectId,
    setAssistantOpen,
    setAssistantDraftPrefill,
    setViewSubLabel,
  } = useWorkbench();
  const today = todayYmdLocal();
  const tomorrow = addDaysYmdLocal(today, 1);

  const [groupMode, setGroupMode] = useState<'time' | 'project'>('time');
  const [statusFilter, setStatusFilter] = useState<'open' | 'waiting' | 'unassigned' | 'done' | 'all'>('open');
  const [searchQuery, setSearchQuery] = useState('');
  const [editingTask, setEditingTask] = useState<TaskItem | null>(null);
  const [followupTask, setFollowupTask] = useState<TaskItem | null>(null);
  const [docTask, setDocTask] = useState<{
    taskId: string;
    taskTitle: string;
    projectId: string;
    projectName: string;
  } | null>(null);
  const [openMenuTaskId, setOpenMenuTaskId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null);

  useEffect(() => {
    setViewSubLabel(groupMode === 'time' ? '按时间' : '按项目');
  }, [groupMode, setViewSubLabel]);

  const createVisible = createOpen || globalModal === 'new_task';
  const closeCreate = () => {
    setCreateOpen(false);
    if (globalModal === 'new_task') setGlobalModal(null);
  };

  const projectNameMap = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects]
  );
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const isSelectionDragClick = useSelectionDragGuard();

  const hasNonEmptySelection = () => {
    const sel = window.getSelection();
    return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
  };

  const pickedIds = useMemo(
    () => new Set(tasks.filter((t) => t.pinned_top3_date === today).map((t) => t.id)),
    [tasks, today]
  );
  const canPinFocus = pickedIds.size < 3;

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const isDone = (t: TaskItem) => t.status === 'done';
    return tasks
      .filter((t) => {
        const inMode =
          statusFilter === 'all' ||
          (statusFilter === 'done' && isDone(t)) ||
          (statusFilter === 'open' && !isDone(t)) ||
          (statusFilter === 'waiting' && !isDone(t) && t.status === 'waiting') ||
          (statusFilter === 'unassigned' && !t.project_id);
        if (!inMode) return false;
        if (q) {
          const projName = (t.project_id ? projectNameMap.get(t.project_id) : '') ?? '';
          const haystack = `${t.title} ${t.note} ${t.waiting_for} ${t.module} ${projName}`.toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) =>
        compareTasksByUrgency(a, b, statusFilter === 'waiting' ? 'waiting' : 'all')
      );
  }, [tasks, statusFilter, searchQuery, projectNameMap]);

  const timeBuckets = useMemo(() => {
    const buckets: Array<{
      key: string;
      title: string;
      dotCls: string;
      items: TaskItem[];
    }> = [
      { key: 'overdue', title: '已逾期', dotCls: 'dot-danger', items: [] },
      { key: 'today', title: '今天', dotCls: 'dot-braun', items: [] },
      { key: 'week', title: '本周内', dotCls: 'dot-ink', items: [] },
      { key: 'later', title: '后续', dotCls: 'dot-muted', items: [] },
      { key: 'nodate', title: '无日期', dotCls: 'dot-faint', items: [] },
      { key: 'done', title: '已完成', dotCls: 'dot-ok', items: [] },
    ];
    const byKey = new Map(buckets.map((b) => [b.key, b]));
    for (const t of filteredTasks) {
      if (t.status === 'done') {
        byKey.get('done')?.items.push(t);
        continue;
      }
      const u = statusFilter === 'waiting' ? waitingUrgencyDate(t) : taskUrgencyDate(t);
      if (!u) {
        byKey.get('nodate')?.items.push(t);
        continue;
      }
      byKey.get(taskTimeBucketKey(u, today))?.items.push(t);
    }
    return buckets.filter((b) => b.items.length > 0);
  }, [filteredTasks, statusFilter, today]);

  const projectGroups = useMemo(() => {
    const map = new Map<string, TaskItem[]>();
    for (const t of filteredTasks) {
      const key = t.project_id || '__unassigned__';
      const list = map.get(key) ?? [];
      list.push(t);
      map.set(key, list);
    }
    const entries = [...map.entries()].map(([key, items]) => ({
      projectId: key === '__unassigned__' ? null : key,
      projectName:
        key === '__unassigned__' ? '未关联项目' : projectNameMap.get(key) ?? key,
      tasks: items,
    }));
    entries.sort((a, b) => {
      if (a.projectId === null && b.projectId !== null) return 1;
      if (a.projectId !== null && b.projectId === null) return -1;
      const at = a.tasks[0];
      const bt = b.tasks[0];
      if (at && bt) return compareTasksByUrgency(at, bt, 'all');
      return 0;
    });
    return entries;
  }, [filteredTasks, projectNameMap]);

  const askAi = (t: TaskItem) => {
    const projName = t.project_id ? projectNameMap.get(t.project_id) : '';
    setAssistantDraftPrefill(
      `请帮我推进任务「${t.title}」${projName ? `（项目：${projName}）` : ''}，给出下一步行动建议。`
    );
    setAssistantOpen(true);
  };

  const openProject = (pid: string) => {
    setSelectedProjectId(pid);
    setActiveView('projects');
  };

  const renderTaskItem = (
    t: TaskItem,
    opts: { showProject?: boolean; showFocusPin?: boolean } = {}
  ) => {
    const { showProject = true, showFocusPin = true } = opts;
    const isDone = t.status === 'done';
    const pid = t.project_id || '';
    const proj = pid ? projectMap.get(pid) ?? null : null;
    const projName = proj?.name ?? (pid ? projectNameMap.get(pid) ?? '' : '');
    const dateMeta = isDone
      ? {
          text: t.completed_at ? shortDate(t.completed_at.slice(0, 10), today) : '已完成',
          cls: 'is-done',
        }
      : formatUrgencyDateMeta(t, today);
    const follow = taskFollowUp(t);
    const followBadge = formatFollowUpBadge(t, today, isDone);
    const showSecondaryFollow = Boolean(follow && follow !== taskUrgencyDate(t) && !isDone);
    const isPinned = t.pinned_top3_date === today;
    const rowUrgencyClass =
      !isDone && dateMeta.cls === 'is-overdue'
        ? ' is-overdue'
        : !isDone && dateMeta.cls === 'is-today'
          ? ' is-today'
          : !isDone && t.status === 'waiting'
            ? ' is-waiting'
            : '';

    const menuOpen = openMenuTaskId === t.id;
    const moreItems: TaskMoreMenuItem[] = [];
    if (t.status === 'waiting' && !isDone) {
      moreItems.push({
        key: 'followup',
        label: '催办话术',
        onSelect: () => setFollowupTask(t),
      });
    }
    if (!isDone && (isPinned || showFocusPin)) {
      moreItems.push({
        key: 'pin',
        label: isPinned ? '取消置顶' : '置顶今日 TOP 3',
        onSelect: () =>
          void runAction(
            'task.set_top3',
            { id: t.id, date: today, pinned: !isPinned },
            {
              baseVersion: t.version,
              toastMessage: isPinned ? '已移出 TOP 3' : '已置顶今日 TOP 3',
            }
          ),
      });
    }
    if (!isDone) {
      moreItems.push({
        key: 'postpone',
        label: '顺延明日',
        onSelect: () =>
          void runAction(
            'task.postpone',
            { id: t.id, dueDate: tomorrow },
            { baseVersion: t.version, toastMessage: `已顺延至 ${tomorrow}` }
          ),
      });
    }
    moreItems.push({
      key: 'delete',
      label: '删除任务',
      danger: true,
      onSelect: () =>
        void runAction(
          'task.delete',
          { id: t.id },
          { baseVersion: t.version, toastMessage: '已删除任务' }
        ),
    });

    return (
      <div
        key={t.id}
        data-entity-id={t.id}
        data-task-id={t.id}
        data-quote-boundary="true"
        className={`task-row task-row-v2 hover-host${isDone ? ' is-done' : ''}${rowUrgencyClass}${
          menuOpen ? ' is-menu-open' : ''
        }${highlightedId === t.id ? ' pulse-highlight' : ''}`}
        onPointerEnter={(e) => {
          if (e.pointerType === 'mouse') setHoveredTaskId(t.id);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setHoveredTaskId(null);
        }}
      >
        <input
          type="checkbox"
          className="task-check"
          checked={isDone}
          onChange={() =>
            void runAction(
              'task.toggle_done',
              { id: t.id },
              { baseVersion: t.version, toastMessage: '任务状态已更新' }
            )
          }
          aria-label={`切换任务完成状态：${t.title || '未命名任务'}`}
        />

        <div className="task-main">
          <div className="task-title-line">
            <span
              className="task-title clickable-title"
              {...quoteBodyAttrs({ entityType: 'task', entityId: t.id, projectId: t.project_id ?? null, field: 'title', version: t.version })}
              onClick={() => {
                if (isSelectionDragClick()) return;
                setEditingTask(t);
              }}
            >
              {t.title || '未命名任务'}
            </span>
            {t.priority === '高' && !isDone ? (
              <span className="task-flag task-flag-high">高</span>
            ) : null}
            {t.status === 'waiting' && !isDone ? (
              <span className="task-flag task-flag-wait">
                等待{t.wait_contact || t.waiting_for ? ` · ${t.wait_contact || t.waiting_for}` : ''}
              </span>
            ) : null}
            {followBadge ? (
              <span className={`v31-followup-badge${followBadge.overdue ? ' is-overdue' : ''}`}>
                {followBadge.text}
              </span>
            ) : null}
            {t.scheduled_date && !isDone ? (
              <span className="task-flag task-flag-sched">
                {shortDate(t.scheduled_date, today)}
                {t.scheduled_start ? ` ${t.scheduled_start}` : ''}
              </span>
            ) : null}
          </div>
          <div className="task-sub-meta">
            {showProject ? (
              pid ? (
                <button
                  type="button"
                  className="task-proj-ref"
                  onClick={() => {
                    if (hasNonEmptySelection()) return;
                    openProject(pid);
                  }}
                >
                  <i className={`proj-dot ${pdotClass(pid)}`} aria-hidden="true" />
                  {proj ? (
                    <span {...quoteBodyAttrs({ entityType: 'project', entityId: proj.id, projectId: proj.id, field: 'name', version: proj.version })}>
                      {projName}
                    </span>
                  ) : (
                    <span>{projName}</span>
                  )}
                </button>
              ) : (
                <span className="task-proj-ref is-none">
                  <i className="proj-dot pdot-none" aria-hidden="true" />
                  <span>未关联项目</span>
                </span>
              )
            ) : null}
            {t.module ? (
              <>
                <span className="task-sub-sep">·</span>
                <span>{t.module}</span>
              </>
            ) : null}
            {showSecondaryFollow ? (
              <>
                <span className="task-sub-sep">·</span>
                <span>跟进 {shortDate(follow, today)}</span>
              </>
            ) : null}
          </div>
        </div>

        <div className="task-right">
          {hoveredTaskId !== t.id && !menuOpen ? (
            <span className={`task-date-col ${dateMeta.cls}`}>{dateMeta.text}</span>
          ) : null}
        </div>
        <div className="hover-actions">
          {pid ? (
            <button
              type="button"
              className="btn btn-sm btn-ghost task-doc-btn"
              onClick={() =>
                setDocTask({
                  taskId: t.id,
                  taskTitle: t.title || '未命名任务',
                  projectId: pid,
                  projectName: projName || pid,
                })
              }
              title="打开该任务的 Markdown 文档"
            >
              文档
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setEditingTask(t)}
          >
            编辑
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost task-ai-btn"
            onClick={() => askAi(t)}
            title="把这条任务交给右侧个人 Agent"
          >
            问 AI
          </button>
          <TaskMoreMenu
            taskId={t.id}
            taskTitle={t.title || '未命名任务'}
            open={menuOpen}
            items={moreItems}
            onOpenChange={(nextOpen) => setOpenMenuTaskId(nextOpen ? t.id : null)}
          />
        </div>
      </div>
    );
  };

  return (
    <div className="tasks-page">
      <div className="tasks-toolbar">
        <input
          id="task-search"
          className="search-input"
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索任务标题、项目、备注…"
          aria-label="搜索任务"
        />
        <select
          className="select"
          value={statusFilter}
          onChange={(e) =>
            setStatusFilter(e.target.value as 'open' | 'waiting' | 'unassigned' | 'done' | 'all')
          }
          aria-label="任务范围"
        >
          <option value="open">未完成</option>
          <option value="waiting">等待中</option>
          <option value="unassigned">未关联项目</option>
          <option value="done">已完成</option>
          <option value="all">全部</option>
        </select>
        <div className="segmented" role="group" aria-label="任务分组方式">
          <button
            type="button"
            className={`seg-btn${groupMode === 'time' ? ' active' : ''}`}
            aria-pressed={groupMode === 'time'}
            onClick={() => setGroupMode('time')}
          >
            按时间
          </button>
          <button
            type="button"
            className={`seg-btn${groupMode === 'project' ? ' active' : ''}`}
            aria-pressed={groupMode === 'project'}
            onClick={() => setGroupMode('project')}
          >
            按项目
          </button>
        </div>
        <button type="button" className="btn primary" onClick={() => setCreateOpen(true)}>
          + 新增任务
        </button>
      </div>

      {filteredTasks.length === 0 ? (
        <div className="empty-state">
          <strong>此范围暂无任务</strong>
        </div>
      ) : groupMode === 'time' ? (
        <div className="task-groups">
          {timeBuckets.map((bucket) => (
            <section key={bucket.key} className="task-group card">
              <div className="task-group-head">
                <span className={`grp-dot ${bucket.dotCls}`} aria-hidden="true" />
                <span className="task-group-title">{bucket.title}</span>
                <span className="mono-count tabular-nums">{pad2(bucket.items.length)}</span>
              </div>
              <div className="task-list">
                {bucket.items.map((t) =>
                  renderTaskItem(t, {
                    showProject: true,
                    showFocusPin: canPinFocus && !pickedIds.has(t.id),
                  })
                )}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="task-groups">
          {projectGroups.map((grp) => (
            <section key={grp.projectId ?? '__unassigned__'} className="task-group card">
              <div className="task-group-head">
                <span className={`proj-dot ${pdotClass(grp.projectId)}`} aria-hidden="true" />
                {grp.projectId ? (
                  <button
                    type="button"
                    className="task-group-link"
                    onClick={() => openProject(grp.projectId as string)}
                  >
                    {grp.projectName}
                  </button>
                ) : (
                  <span className="task-group-title">未关联项目</span>
                )}
                <span className="mono-count tabular-nums">{pad2(grp.tasks.length)}</span>
              </div>
              <div className="task-list">
                {grp.tasks.map((t) =>
                  renderTaskItem(t, {
                    showProject: false,
                    showFocusPin: canPinFocus && !pickedIds.has(t.id),
                  })
                )}
              </div>
            </section>
          ))}
        </div>
      )}

      {createVisible ? <CreateTaskModal projects={projects} onClose={closeCreate} /> : null}

      {followupTask ? (
        <FollowupDraftModal task={followupTask} onClose={() => setFollowupTask(null)} />
      ) : null}

      {docTask ? (
        <DocumentVersionModal
          key={`${docTask.projectId}:${docTask.taskId}`}
          projectId={docTask.projectId}
          projectName={docTask.projectName}
          taskId={docTask.taskId}
          taskTitle={docTask.taskTitle}
          onClose={() => setDocTask(null)}
          onToast={(message, tone) =>
            showToast(message, tone === 'error' || tone === 'warning' ? tone : 'success')
          }
        />
      ) : null}

      {editingTask ? (
        <TaskEditModal
          task={editingTask}
          projects={projects}
          onClose={() => setEditingTask(null)}
          onSave={async (patch, baseVersion) => {
            await runAction('task.update', patch, { baseVersion, toastMessage: '任务已更新' });
          }}
          onDelete={async (id, baseVersion) => {
            await runAction('task.delete', { id }, { baseVersion, toastMessage: '已删除任务' });
          }}
        />
      ) : null}
    </div>
  );
}
