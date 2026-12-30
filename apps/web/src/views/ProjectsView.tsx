import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  WORKFLOW_FLOWS,
  getDefaultStageTemplateEntries,
  isTemplateModifiedFromDefault,
  stagesOfProjectType,
} from '@workbench/shared';
import type { StageTemplateEntry } from '@workbench/shared';
import { GripIcon } from '../components/Icons';
import { IosSwitch } from '../components/IosSwitch';
import { DocumentVersionModal } from '../components/DocumentVersionModal';
import { ProjectBriefDrawer } from '../components/ProjectBriefDrawer';
import { QuotableText } from '../components/QuotableText';
import { TaskEditModal } from '../components/TaskEditModal';
import { VoiceTextarea } from '../components/VoiceInput';
import { apiFetch, todayYmdLocal } from '../lib/api';
import { shouldInitiateItemDragStart } from '../lib/calendar-grid';
import type { ProjectItem, TaskItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

interface ProjectMemberRow {
  userId: string;
  username: string;
  displayName: string;
  role: 'owner' | 'editor' | 'viewer';
}

interface DirectoryUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
}

type GroupBy = 'none' | 'risk' | 'waiting' | 'type';
type SortBy = 'updatedAt' | 'due' | 'bidDue' | 'name' | 'risk' | 'priority' | 'stage';

interface StageTemplateEditorState {
  mode: 'create' | 'edit';
  originalName: string;
  builtinKey?: string;
  name: string;
  stages: string[];
}

function useSelectionDragGuard(): () => boolean {
  const dragRef = useRef(false);
  const downRef = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      dragRef.current = false;
      downRef.current = { x: e.clientX, y: e.clientY };
    };
    const onMove = (e: MouseEvent) => {
      if (!downRef.current) return;
      if (Math.hypot(e.clientX - downRef.current.x, e.clientY - downRef.current.y) > 4) {
        dragRef.current = true;
      }
    };
    const onUp = () => {
      downRef.current = null;
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
    };
  }, []);
  return () => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return true;
    if (dragRef.current) {
      dragRef.current = false;
      return true;
    }
    return false;
  };
}

const RISK_VALUES = ['低', '中', '高', '紧急'];
const RISK_RANK: Record<string, number> = { 紧急: 0, 高: 1, 中: 2, 低: 3 };
const PRIORITY_RANK: Record<string, number> = { 高: 0, 中: 1, 低: 2 };

const SMART_GROUPS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'urgent', label: '紧急' },
  { key: 'risk', label: '风险' },
  { key: 'waiting', label: '等待反馈' },
  { key: 'normal', label: '正常推进' },
  { key: 'stale', label: '长期未更新' },
  { key: 'archived', label: '已归档' },
];

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

function ymdToUtc(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
}

/** a - b in whole days. */
function diffDays(a: string, b: string): number {
  return Math.round((ymdToUtc(a) - ymdToUtc(b)) / 86400000);
}

function shortDate(value: string, today: string): string {
  const k = (value || '').slice(0, 10);
  if (!k) return '—';
  return k.slice(0, 4) === today.slice(0, 4) ? k.slice(5) : k;
}

function isProjectArchived(p: ProjectItem): boolean {
  return p.status === 'archived';
}

function parseProjectExtra(p: ProjectItem): Record<string, unknown> {
  try {
    const parsed = JSON.parse(p.extra_json || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extraString(extra: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = extra[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function projectBidDue(p: ProjectItem): string {
  return extraString(parseProjectExtra(p), ['bidDue', 'bid_due']);
}

function projectFollowUp(p: ProjectItem): string {
  return extraString(parseProjectExtra(p), ['followUp', 'follow_up', 'follow_up_date']);
}

function projectWaitingFor(p: ProjectItem): string {
  return extraString(parseProjectExtra(p), ['waitingFor', 'waiting_for', 'waitingOn', 'waiting_on']);
}

function isProjectWaiting(p: ProjectItem): boolean {
  const extra = parseProjectExtra(p);
  return extra.waiting === true || Boolean(projectWaitingFor(p));
}

function riskBadgeClass(risk: string): string {
  if (risk === '紧急') return 'badge-danger';
  if (risk === '高') return 'badge-warn';
  if (risk === '中') return 'badge-info';
  return 'badge-muted';
}

function smartGroupOf(p: ProjectItem, today: string, staleDays: number): string {
  if (isProjectArchived(p)) return 'archived';
  const due = p.due_date || '';
  if (p.risk === '紧急' || (due && due < today)) return 'urgent';
  if (p.risk === '高') return 'risk';
  if (isProjectWaiting(p)) return 'waiting';
  const updated = (p.updated_at || p.created_at || '').slice(0, 10);
  if (updated && diffDays(today, updated) > staleDays) return 'stale';
  return 'normal';
}

function projectGroupKey(p: ProjectItem, groupBy: GroupBy): string {
  if (groupBy === 'risk') return p.risk || '未评估风险';
  if (groupBy === 'waiting') return isProjectWaiting(p) ? '等待反馈' : '正常推进';
  if (groupBy === 'type') return p.type || '未分类';
  return '';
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

/* ------------------------------------------------------------------ */
/* View                                                                */
/* ------------------------------------------------------------------ */

export function ProjectsView({ initialMode = 'table' }: { initialMode?: 'table' | 'board' | 'smart' }) {
  const {
    actor,
    capabilities,
    activeView,
    setViewSubLabel,
    features,
    projects,
    tasks,
    settings,
    stageTemplateEntries,
    projectTypes,
    selectedProjectId,
    setSelectedProjectId,
    highlightedId,
    globalModal,
    setGlobalModal,
    runAction,
    setAssistantOpen,
    setAssistantDraftPrefill,
    showToast,
  } = useWorkbench();

  const canShareProjects = features.projectSharing && capabilities.shareProjects;
  const today = todayYmdLocal();
  const isSelectionDragClick = useSelectionDragGuard();
  const reminders = (settings.reminders as Record<string, number> | undefined) ?? {};
  const staleDays = Number(reminders.staleDays ?? 7);

  const [viewMode, setViewMode] = useState<'table' | 'board'>(initialMode === 'table' ? 'table' : 'board');
  const [boardMode, setBoardMode] = useState<'stage' | 'risk'>(initialMode === 'smart' ? 'risk' : 'stage');
  const [dragOverStage, setDragOverStage] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [boardType, setBoardType] = useState(initialMode === 'smart' ? 'all' : '');
  const [boardArchived, setBoardArchived] = useState(false);

  // Table filters
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [stageFilter, setStageFilter] = useState('');
  const [riskFilter, setRiskFilter] = useState('');
  const [groupBy, setGroupBy] = useState<GroupBy>('none');
  const [sortBy, setSortBy] = useState<SortBy>('updatedAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [showArchived, setShowArchived] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  // Create project modal
  const [createOpen, setCreateOpen] = useState(false);
  const [formName, setFormName] = useState('');
  const [formClient, setFormClient] = useState('');
  const [formType, setFormType] = useState<string>(projectTypes[0] ?? '通用项目');
  const [formPriority, setFormPriority] = useState('中');
  const [formDue, setFormDue] = useState('');

  // Stage templates CRUD editor
  const [tplEditor, setTplEditor] = useState<StageTemplateEditorState | null>(null);
  const [tplNewStage, setTplNewStage] = useState('');
  const [tplError, setTplError] = useState('');
  const [tplSaving, setTplSaving] = useState(false);

  // Project Detail editable fields
  const [progDraft, setProgDraft] = useState('');
  const [nextStepDraft, setNextStepDraft] = useState('');
  const [stageDraft, setStageDraft] = useState('');

  // Project Detail sub-task add modal & edit task modal
  const [subTaskOpen, setSubTaskOpen] = useState(false);
  const [subTaskTitle, setSubTaskTitle] = useState('');
  const [subTaskModule, setSubTaskModule] = useState('');
  const [subTaskDue, setSubTaskDue] = useState('');
  const [editingTask, setEditingTask] = useState<TaskItem | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ProjectItem | null>(null);
  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null);

  // Project Document & Enterprise Sharing state (frozen extension slot when features.projectSharing=false)
  const [docTaskId, setDocTaskId] = useState('');
  const [docModalOpen, setDocModalOpen] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [members, setMembers] = useState<ProjectMemberRow[]>([]);
  const [canManageMembers, setCanManageMembers] = useState(false);
  const [directoryUsers, setDirectoryUsers] = useState<DirectoryUser[]>([]);
  const [shareUserId, setShareUserId] = useState('');
  const [shareRole, setShareRole] = useState<'editor' | 'viewer'>('editor');

  useEffect(() => {
    setViewMode(initialMode === 'table' ? 'table' : 'board');
    setBoardMode(initialMode === 'smart' ? 'risk' : 'stage');
    setBoardType(initialMode === 'smart' ? 'all' : '');
  }, [initialMode]);

  useEffect(() => {
    if (selectedProjectId) {
      setViewSubLabel('项目详情');
    } else if (activeView === 'board') {
      setViewSubLabel(boardMode === 'stage' ? '阶段看板' : '风险与等待');
    } else if (activeView === 'projects') {
      setViewSubLabel('列表');
    }
  }, [activeView, boardMode, selectedProjectId, setViewSubLabel]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );
  const selectedProjectKey = selectedProject?.id ?? null;
  const docTask = docTaskId ? tasks.find((t) => t.id === docTaskId) ?? null : null;

  // Sync detail form fields
  useEffect(() => {
    if (!selectedProject) return;
    setProgDraft(selectedProject.progress_summary ?? '');
    setNextStepDraft(selectedProject.next_step ?? '');
    setStageDraft(selectedProject.stage ?? '');
    setConfirmDeleteOpen(false);
  }, [selectedProject]);

  // Load members only if enterprise sharing enabled
  useEffect(() => {
    if (!selectedProjectKey) {
      setDocModalOpen(false);
      setDocTaskId('');
      setSubTaskOpen(false);
      setMembers([]);
      setCanManageMembers(false);
      return;
    }
    setDocTaskId('');
    let active = true;
    void (async () => {
      try {
        if (canShareProjects) {
          const memRes = await apiFetch<{ members: ProjectMemberRow[]; canManage: boolean }>(
            `/api/projects/${encodeURIComponent(selectedProjectKey)}/members`
          ).catch(() => ({ members: [], canManage: false }));
          if (!active) return;
          setMembers(memRes.members);
          setCanManageMembers(memRes.canManage);
        }
      } catch {
        // ignore
      }
    })();
    return () => {
      active = false;
    };
  }, [selectedProjectKey, canShareProjects]);

  const openShareModal = async () => {
    setShareOpen(true);
    try {
      const res = await apiFetch<{ users: DirectoryUser[] }>('/api/users/directory');
      setDirectoryUsers(res.users.filter((u) => u.id !== selectedProject?.owner_id));
    } catch {
      setDirectoryUsers([]);
    }
  };

  const createVisible = createOpen || globalModal === 'new_project';
  const templatesVisible = globalModal === 'stage_templates';
  const closeCreate = () => {
    setCreateOpen(false);
    if (globalModal === 'new_project') setGlobalModal(null);
  };

  useEffect(() => {
    if (createVisible) {
      setFormType(projectTypes[0] ?? '通用项目');
    }
    // Only reset when the New Project modal transitions open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createVisible]);

  useEffect(() => {
    if (!templatesVisible) {
      setTplEditor(null);
      setTplNewStage('');
      setTplError('');
    }
  }, [templatesVisible]);

  const saveStageTemplates = async (nextItems: StageTemplateEntry[], toastMessage: string) => {
    await runAction(
      'user.settings.update',
      {
        key: 'stage_templates',
        value: {
          items: nextItems.map((entry) => ({
            name: entry.name,
            stages: [...entry.stages],
            ...(entry.builtinKey ? { builtinKey: entry.builtinKey } : {}),
          })),
        },
      },
      { toastMessage }
    );
  };

  const openCreateTemplate = () => {
    setTplEditor({ mode: 'create', originalName: '', name: '', stages: [] });
    setTplNewStage('');
    setTplError('');
  };

  const openEditTemplate = (entry: StageTemplateEntry) => {
    setTplEditor({
      mode: 'edit',
      originalName: entry.name,
      builtinKey: entry.builtinKey,
      name: entry.name,
      stages: [...entry.stages],
    });
    setTplNewStage('');
    setTplError('');
  };

  const closeTemplateEditor = () => {
    setTplEditor(null);
    setTplNewStage('');
    setTplError('');
  };

  const appendStagesFromInput = (raw: string) => {
    const parts = raw
      .split(/[,，]/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setTplEditor((prev) => {
      if (!prev) return prev;
      const nextStages = [...prev.stages];
      for (const part of parts) {
        if (!nextStages.includes(part)) nextStages.push(part);
      }
      return { ...prev, stages: nextStages };
    });
    setTplNewStage('');
    setTplError('');
  };

  const moveEditorStage = (index: number, delta: -1 | 1) => {
    setTplEditor((prev) => {
      if (!prev) return prev;
      const target = index + delta;
      if (target < 0 || target >= prev.stages.length) return prev;
      const next = [...prev.stages];
      const tmp = next[index]!;
      next[index] = next[target]!;
      next[target] = tmp;
      return { ...prev, stages: next };
    });
  };

  const removeEditorStage = (index: number) => {
    setTplEditor((prev) => {
      if (!prev) return prev;
      return { ...prev, stages: prev.stages.filter((_, i) => i !== index) };
    });
    setTplError('');
  };

  const handleSaveTemplate = async () => {
    if (!tplEditor || tplSaving) return;
    const name = tplEditor.name.trim();
    const stages = tplEditor.stages.map((stage) => stage.trim()).filter(Boolean);
    if (!name) {
      setTplError('请输入模板名称');
      return;
    }
    if (stages.length === 0) {
      setTplError('请至少添加一个阶段');
      return;
    }
    if (
      stageTemplateEntries.some(
        (entry) => entry.name === name && entry.name !== tplEditor.originalName
      )
    ) {
      setTplError(`已存在同名模板「${name}」`);
      return;
    }
    const nextEntry: StageTemplateEntry = { name, stages };
    if (tplEditor.builtinKey) nextEntry.builtinKey = tplEditor.builtinKey;
    const nextItems =
      tplEditor.mode === 'create'
        ? [...stageTemplateEntries, nextEntry]
        : stageTemplateEntries.map((entry) =>
            entry.name === tplEditor.originalName ? nextEntry : entry
          );
    setTplSaving(true);
    try {
      await saveStageTemplates(
        nextItems,
        tplEditor.mode === 'create' ? `已新建阶段模板「${name}」` : `已保存阶段模板「${name}」`
      );
      closeTemplateEditor();
    } catch {
      // runAction already toasted the error
    } finally {
      setTplSaving(false);
    }
  };

  const handleDeleteTemplate = async (entry: StageTemplateEntry) => {
    if (entry.builtinKey || tplSaving) return;
    setTplSaving(true);
    try {
      const nextItems = stageTemplateEntries.filter((item) => item.name !== entry.name);
      await saveStageTemplates(nextItems, `已删除阶段模板「${entry.name}」`);
      if (tplEditor?.originalName === entry.name) closeTemplateEditor();
    } catch {
      // runAction already toasted the error
    } finally {
      setTplSaving(false);
    }
  };

  const handleResetTemplate = async (entry: StageTemplateEntry) => {
    const key = entry.builtinKey;
    if (!key || !WORKFLOW_FLOWS[key] || tplSaving) return;
    const resetEntry: StageTemplateEntry = {
      name: key,
      stages: [...(WORKFLOW_FLOWS[key] ?? [])],
      builtinKey: key,
    };
    const nextItems = stageTemplateEntries
      .filter((item) => item.name === entry.name || item.name !== key)
      .map((item) => (item.name === entry.name ? resetEntry : item));
    setTplSaving(true);
    try {
      await saveStageTemplates(nextItems, `已恢复「${key}」默认阶段`);
      if (tplEditor?.originalName === entry.name) closeTemplateEditor();
    } catch {
      // runAction already toasted the error
    } finally {
      setTplSaving(false);
    }
  };

  const handleResetAllTemplates = async () => {
    if (tplSaving) return;
    setTplSaving(true);
    try {
      await saveStageTemplates(getDefaultStageTemplateEntries(), '已恢复全部默认阶段模板');
      closeTemplateEditor();
    } catch {
      // runAction already toasted the error
    } finally {
      setTplSaving(false);
    }
  };

  const templatesCustomized =
    stageTemplateEntries.length !== getDefaultStageTemplateEntries().length ||
    stageTemplateEntries.some(
      (entry) => !entry.builtinKey || isTemplateModifiedFromDefault(entry)
    );

  const allStages = useMemo(() => {
    const set = new Set<string>();
    for (const entry of stageTemplateEntries) for (const s of entry.stages) set.add(s);
    for (const p of projects) if (p.stage) set.add(p.stage);
    return [...set];
  }, [projects, stageTemplateEntries]);

  const stageFilterOptions = useMemo(() => {
    if (!typeFilter) return allStages;
    const set = new Set<string>(stagesOfProjectType(typeFilter, settings.stage_templates));
    for (const p of projects) {
      if (p.type === typeFilter && p.stage) set.add(p.stage);
    }
    return [...set];
  }, [typeFilter, allStages, projects, settings.stage_templates]);

  const filteredProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = projects.filter((p) => {
      if (!showArchived && isProjectArchived(p)) return false;
      if (typeFilter && p.type !== typeFilter) return false;
      if (stageFilter && p.stage !== stageFilter) return false;
      if (riskFilter && p.risk !== riskFilter) return false;
      if (q) {
        const hay = [
          p.name,
          p.client,
          p.type,
          p.stage,
          p.progress_summary,
          p.next_step,
          projectWaitingFor(p),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const dir = sortDir === 'asc' ? 1 : -1;
    const sorter = (p: ProjectItem): string | number => {
      switch (sortBy) {
        case 'due':
          return p.due_date || '9999-99-99';
        case 'bidDue':
          return projectBidDue(p) || '9999-99-99';
        case 'name':
          return String(p.name || '').toLowerCase();
        case 'risk':
          return RISK_RANK[p.risk] ?? 9;
        case 'priority':
          return PRIORITY_RANK[p.priority] ?? 9;
        case 'stage':
          return p.stage || '';
        case 'updatedAt':
        default:
          return p.updated_at || p.created_at || '';
      }
    };
    return list.slice().sort((a, b) => {
      const av = sorter(a);
      const bv = sorter(b);
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN');
    });
  }, [projects, showArchived, typeFilter, stageFilter, riskFilter, search, sortBy, sortDir]);

  const tableGroups = useMemo(() => {
    if (groupBy === 'none') return [{ key: '__all__', label: '', items: filteredProjects }];
    const map = new Map<string, ProjectItem[]>();
    for (const p of filteredProjects) {
      const key = projectGroupKey(p, groupBy);
      const arr = map.get(key) ?? [];
      arr.push(p);
      map.set(key, arr);
    }
    return [...map.entries()].map(([key, items]) => ({ key, label: key, items }));
  }, [filteredProjects, groupBy]);

  const openTaskCountByProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tasks) {
      if (!t.project_id || t.status === 'done') continue;
      counts.set(t.project_id, (counts.get(t.project_id) ?? 0) + 1);
    }
    return counts;
  }, [tasks]);

  const activeAdvCount =
    (riskFilter ? 1 : 0) + (groupBy !== 'none' ? 1 : 0) + (showArchived ? 1 : 0);
  const hasAnyFilter = Boolean(search || typeFilter || stageFilter || activeAdvCount);

  const resetFilters = () => {
    setSearch('');
    setTypeFilter('');
    setStageFilter('');
    setRiskFilter('');
    setGroupBy('none');
    setShowArchived(false);
  };

  // Board derived data
  const scopedBoardProjects = useMemo(
    () => projects.filter((p) => boardArchived || !isProjectArchived(p)),
    [projects, boardArchived]
  );

  const effectiveBoardType = projectTypes.includes(boardType)
    ? boardType
    : scopedBoardProjects.find((p) => p.type)?.type || projectTypes[0] || '通用项目';

  const boardFiltered = useMemo(() => {
    if (boardMode === 'risk') {
      return scopedBoardProjects.filter(
        (p) => !boardType || boardType === 'all' || p.type === boardType
      );
    }
    return scopedBoardProjects.filter((p) => p.type === effectiveBoardType);
  }, [scopedBoardProjects, boardMode, boardType, effectiveBoardType]);

  const stageColumns = useMemo(() => {
    if (boardMode !== 'stage') return [];
    const stages = [...stagesOfProjectType(effectiveBoardType, settings.stage_templates)];
    const extras = [
      ...new Set(
        boardFiltered
          .map((p) => p.stage || '')
          .filter((s) => s && !stages.includes(s))
      ),
    ];
    return [
      ...stages.map((stage) => ({
        key: stage,
        label: stage,
        droppable: true,
        items: boardFiltered.filter((p) => (p.stage || '') === stage),
      })),
      ...extras.map((stage) => ({
        key: stage,
        label: stage,
        droppable: false,
        items: boardFiltered.filter((p) => p.stage === stage),
      })),
    ];
  }, [boardMode, effectiveBoardType, boardFiltered, settings.stage_templates]);

  const riskColumns = useMemo(
    () =>
      SMART_GROUPS.map((g) => ({
        key: g.key,
        label: g.label,
        droppable: false,
        items: boardFiltered.filter((p) => smartGroupOf(p, today, staleDays) === g.key),
      })),
    [boardFiltered, today, staleDays]
  );

  const pendingProjects = useMemo(
    () => (boardMode === 'stage' ? boardFiltered.filter((p) => !p.stage) : []),
    [boardMode, boardFiltered]
  );

  const handleChangeStage = async (p: ProjectItem, stage: string) => {
    if (stage === (p.stage || '')) return;
    await runAction(
      'project.update_progress',
      { id: p.id, stage },
      { baseVersion: p.version, toastMessage: `「${p.name}」阶段已切至「${stage || '待确认'}」` }
    );
  };

  const handleDropStage = async (stage: string, e: React.DragEvent) => {
    e.preventDefault();
    const id = e.dataTransfer.getData('text/plain');
    const p = projects.find((x) => x.id === id);
    if (!p || p.stage === stage) return;
    await handleChangeStage(p, stage);
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) return;
    const stages = stagesOfProjectType(formType, settings.stage_templates);
    await runAction(
      'project.create',
      {
        name: formName.trim(),
        client: formClient.trim(),
        type: formType,
        stage: stages[0] ?? '进行中',
        priority: formPriority,
        dueDate: formDue,
      },
      { toastMessage: '已创建项目' }
    );
    setFormName('');
    setFormClient('');
    setFormDue('');
    closeCreate();
  };

  const askAiTask = (t: TaskItem) => {
    setAssistantDraftPrefill(`请帮我推进任务「${t.title}」，给出下一步行动建议。`);
    setAssistantOpen(true);
  };

  // Global modals (Topbar-driven) — rendered in both list and detail layouts.
  const modalsNode = (
    <>
      {createVisible ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新建项目">
          <div className="modal-card">
            <div className="modal-head">
              <h3 className="modal-title">新建项目</h3>
              <button type="button" className="icon-btn" onClick={closeCreate} aria-label="关闭">
                ✕
              </button>
            </div>
            <form className="form-grid" onSubmit={handleCreateProject}>
              <div>
                <label className="field-label" htmlFor="new-proj-name">
                  项目名称
                </label>
                <input
                  id="new-proj-name"
                  className="input"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="例如：某医院双活存储扩容"
                  required
                  autoFocus
                />
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="new-proj-client">
                    客户名称
                  </label>
                  <input
                    id="new-proj-client"
                    className="input"
                    value={formClient}
                    onChange={(e) => setFormClient(e.target.value)}
                    placeholder="选填"
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="new-proj-type">
                    业务类型
                  </label>
                  <select
                    id="new-proj-type"
                    className="select"
                    value={formType}
                    onChange={(e) => setFormType(e.target.value)}
                  >
                    {projectTypes.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="new-proj-prio">
                    优先级
                  </label>
                  <select
                    id="new-proj-prio"
                    className="select"
                    value={formPriority}
                    onChange={(e) => setFormPriority(e.target.value)}
                  >
                    <option value="高">高</option>
                    <option value="中">中</option>
                    <option value="低">低</option>
                  </select>
                </div>
                <div>
                  <label className="field-label" htmlFor="new-proj-due">
                    截止日期
                  </label>
                  <input
                    id="new-proj-due"
                    className="input tabular-nums"
                    type="date"
                    value={formDue}
                    onChange={(e) => setFormDue(e.target.value)}
                  />
                </div>
              </div>
              <div className="modal-foot">
                <button type="button" className="btn" onClick={closeCreate}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary">
                  确认创建
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {templatesVisible ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="阶段模板">
          <div className="modal-card modal-card-wide">
            <div className="modal-head">
              <h3 className="modal-title">阶段模板</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setGlobalModal(null)}
                aria-label="关闭"
              >
                ✕
              </button>
            </div>
            <div className="stage-tpl-toolbar">
              <p className="muted small">
                每种业务类型对应一条阶段流程。
              </p>
              <div className="stage-tpl-actions">
                {templatesCustomized ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={tplSaving}
                    onClick={() => void handleResetAllTemplates()}
                  >
                    恢复全部默认
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={openCreateTemplate}
                >
                  + 新建模板
                </button>
              </div>
            </div>
            <div className="stage-tpl-list">
              {tplEditor ? (
                <div className="stage-tpl-card is-editing">
                  <div className="stage-tpl-head">
                    <div className="stage-tpl-title-group">
                      <strong>
                        {tplEditor.mode === 'create'
                          ? '新建阶段模板'
                          : `编辑模板：${tplEditor.originalName}`}
                      </strong>
                    </div>
                  </div>
                  <div className="stage-tpl-editor">
                    <label className="field" htmlFor="stage-tpl-name">
                      <span>模板名称</span>
                      <input
                        id="stage-tpl-name"
                        className="input"
                        aria-label="模板名称"
                        placeholder="例如：研发交付"
                        value={tplEditor.name}
                        onChange={(e) => {
                          const value = e.target.value;
                          setTplEditor((prev) => (prev ? { ...prev, name: value } : prev));
                          setTplError('');
                        }}
                      />
                    </label>
                    <div className="field">
                      <span>阶段顺序</span>
                      <div className="stage-chip-list">
                        {tplEditor.stages.length === 0 ? (
                          <span className="muted small">还没有阶段</span>
                        ) : null}
                        {tplEditor.stages.map((stage, idx) => (
                          <span key={`${stage}-${idx}`} className="stage-chip-item">
                            <span>{stage}</span>
                            <button
                              type="button"
                              className="stage-chip-btn"
                              aria-label={`上移阶段：${stage}`}
                              title="前移"
                              disabled={idx === 0}
                              onClick={() => moveEditorStage(idx, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="stage-chip-btn"
                              aria-label={`下移阶段：${stage}`}
                              title="后移"
                              disabled={idx === tplEditor.stages.length - 1}
                              onClick={() => moveEditorStage(idx, 1)}
                            >
                              ↓
                            </button>
                            <button
                              type="button"
                              className="stage-chip-btn"
                              aria-label={`删除阶段：${stage}`}
                              title="移除"
                              onClick={() => removeEditorStage(idx)}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="stage-add-row">
                      <input
                        className="input"
                        aria-label="新增阶段"
                        placeholder="阶段名，逗号可批量添加"
                        value={tplNewStage}
                        onChange={(e) => setTplNewStage(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            appendStagesFromInput(tplNewStage);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => appendStagesFromInput(tplNewStage)}
                      >
                        添加阶段
                      </button>
                    </div>
                    {tplError ? (
                      <div className="muted small text-danger" role="alert">
                        {tplError}
                      </div>
                    ) : null}
                    <div className="stage-tpl-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={tplSaving}
                        onClick={() => void handleSaveTemplate()}
                      >
                        {tplSaving ? '保存中…' : '保存模板'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={closeTemplateEditor}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}
              {stageTemplateEntries.map((entry) => {
                const modified = isTemplateModifiedFromDefault(entry);
                const editing =
                  tplEditor?.mode === 'edit' && tplEditor.originalName === entry.name;
                return (
                  <div
                    key={entry.name}
                    className={`stage-tpl-card${editing ? ' is-editing' : ''}`}
                  >
                    <div className="stage-tpl-head">
                      <div className="stage-tpl-title-group">
                        <strong>{entry.name}</strong>
                        <span className="badge badge-muted">
                          {entry.builtinKey ? '内置' : '自定义'}
                        </span>
                        {modified ? <span className="badge badge-warn">已修改</span> : null}
                        <span className="mono-count tabular-nums">
                          {entry.stages.length} 阶段
                        </span>
                      </div>
                      <div className="stage-tpl-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => openEditTemplate(entry)}
                        >
                          编辑
                        </button>
                        {!entry.builtinKey ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost text-danger"
                            disabled={tplSaving}
                            onClick={() => void handleDeleteTemplate(entry)}
                          >
                            删除
                          </button>
                        ) : null}
                        {entry.builtinKey && modified ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={tplSaving}
                            onClick={() => void handleResetTemplate(entry)}
                          >
                            恢复默认
                          </button>
                        ) : null}
                      </div>
                    </div>
                    <div className="task-meta">
                      {entry.stages.map((s, idx) => (
                        <React.Fragment key={`${s}-${idx}`}>
                          {idx > 0 ? <span aria-hidden="true">→</span> : null}
                          <span className="badge badge-muted">{s}</span>
                        </React.Fragment>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => setGlobalModal(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );

  // --- PROJECT DETAIL VIEW ---
  if (selectedProject) {
    const projTasks = tasks.filter((t) => t.project_id === selectedProject.id);
    const doneTasksCount = projTasks.filter((t) => t.status === 'done').length;
    const stages = [...stagesOfProjectType(selectedProject.type, settings.stage_templates)];
    const currentStageIdx = stages.indexOf(selectedProject.stage || '');
    const archived = isProjectArchived(selectedProject);
    const waiting = isProjectWaiting(selectedProject);
    const waitingFor = projectWaitingFor(selectedProject);
    const followUp = projectFollowUp(selectedProject);
    const bidDue = projectBidDue(selectedProject);
    const dueOverdue = Boolean(
      selectedProject.due_date && selectedProject.due_date < today && !archived
    );
    const followOverdue = Boolean(followUp && followUp < today && waiting);
    const canManageProjectShare =
      canShareProjects &&
      (canManageMembers || actor?.userId === selectedProject.owner_id);

    // Group project tasks by module
    const tasksByModule = (() => {
      const map = new Map<string, TaskItem[]>();
      for (const t of projTasks) {
        const key = t.module?.trim() || '未分模块';
        const list = map.get(key) ?? [];
        list.push(t);
        map.set(key, list);
      }
      return [...map.entries()]
        .sort(([a], [b]) => {
          if (a === '未分模块') return 1;
          if (b === '未分模块') return -1;
          return a.localeCompare(b, 'zh-Hans-CN');
        })
        .map(([mod, list]) => {
          const sorted = list.slice().sort((a, b) => {
            const ad = a.status === 'done' ? 1 : 0;
            const bd = b.status === 'done' ? 1 : 0;
            if (ad !== bd) return ad - bd;
            const au = taskDue(a) || '9999-99-99';
            const bu = taskDue(b) || '9999-99-99';
            if (au !== bu) return au < bu ? -1 : 1;
            return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
          });
          return [mod, sorted] as [string, TaskItem[]];
        });
    })();

    const handleSaveProgress = async (e: React.FormEvent) => {
      e.preventDefault();
      await runAction(
        'project.update',
        {
          id: selectedProject.id,
          progressSummary: progDraft,
          nextStep: nextStepDraft,
          stage: stageDraft,
        },
        { baseVersion: selectedProject.version, toastMessage: '项目进展与属性已保存' }
      );
    };

    const handleAddSubTask = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!subTaskTitle.trim()) return;
      await runAction(
        'task.create',
        {
          projectId: selectedProject.id,
          title: subTaskTitle.trim(),
          module: subTaskModule.trim(),
          dueDate: subTaskDue,
        },
        { toastMessage: '已新增项目子任务' }
      );
      setSubTaskTitle('');
      setSubTaskModule('');
      setSubTaskDue('');
      setSubTaskOpen(false);
    };

    const renderSubTaskRow = (t: TaskItem) => {
      const done = t.status === 'done';
      const follow = taskFollowUp(t);
      const followBadge = formatFollowUpBadge(t, today, done);
      const dateMeta = done
        ? {
            text: t.completed_at ? shortDate(t.completed_at.slice(0, 10), today) : '已完成',
            cls: 'is-done',
          }
        : formatUrgencyDateMeta(t, today);
      const rowClass =
        'task-row task-row-v2 hover-host' +
        (done ? ' is-done' : '') +
        (!done && dateMeta.cls === 'is-overdue'
          ? ' is-overdue'
          : !done && dateMeta.cls === 'is-today'
            ? ' is-today'
            : '') +
        (highlightedId === t.id ? ' pulse-highlight' : '');
      return (
        <div
          key={t.id}
          data-entity-id={t.id}
          data-task-id={t.id}
          data-quote-boundary="true"
          className={rowClass}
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
            checked={done}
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
                onClick={() => {
                  if (isSelectionDragClick()) return;
                  setEditingTask(t);
                }}
              >
                {t.title ? (
                  <QuotableText
                    entityType="task"
                    entityId={t.id}
                    projectId={t.project_id ?? null}
                    field="title"
                    version={t.version}
                  >
                    {t.title}
                  </QuotableText>
                ) : (
                  '未命名任务'
                )}
              </span>
              {t.priority === '高' && !done ? (
                <span className="task-flag task-flag-high">高</span>
              ) : null}
              {t.status === 'waiting' && !done ? (
                <span className="task-flag task-flag-wait">
                  等待{t.waiting_for ? ` · ${t.waiting_for}` : ''}
                </span>
              ) : null}
              {followBadge ? (
                <span className={`v31-followup-badge${followBadge.overdue ? ' is-overdue' : ''}`}>
                  {followBadge.text}
                </span>
              ) : null}
            </div>
            <div className="task-sub-meta">
              {t.module ? <span>{t.module}</span> : null}
              {follow && follow !== taskUrgencyDate(t) && !done ? (
                <>
                  {t.module ? <span className="task-sub-sep">·</span> : null}
                  <span>跟进 {shortDate(follow, today)}</span>
                </>
              ) : null}
              <button
                type="button"
                className="btn btn-sm btn-ghost task-doc-btn"
                onClick={() => {
                  setDocTaskId(t.id);
                  setDocModalOpen(true);
                }}
                title="打开该子任务的 Markdown 文档"
              >
                文档
              </button>
            </div>
          </div>
          <div className="task-right">
            {hoveredTaskId !== t.id ? (
              <span className={`task-date-col ${dateMeta.cls}`}>{dateMeta.text}</span>
            ) : null}
          </div>
          <div className="hover-actions">
              <button
                type="button"
                className="btn btn-sm btn-ghost task-ai-btn"
                onClick={() => askAiTask(t)}
                title="把这条任务交给右侧个人 Agent"
              >
                问 AI
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setEditingTask(t)}
              >
                编辑
              </button>
            </div>
        </div>
      );
    };

    return (
      <div className="section-stack">
        {/* Detail Hero */}
        <section className="card card-pad project-detail-hero">
          <div className="toolbar detail-hero project-detail-topbar">
            <button
              type="button"
              className="btn btn-sm project-back-btn"
              onClick={() => {
                setDocTaskId('');
                setDocModalOpen(false);
                setSelectedProjectId(null);
              }}
            >
              ← 返回项目列表
            </button>
            <div className="toolbar-group detail-actions">
              {canManageProjectShare ? (
                <button type="button" className="btn btn-sm" onClick={() => void openShareModal()}>
                  共享成员 ({members.length})
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-sm"
                disabled={selectedProject.ai_scope_policy === 'isolated'}
                title={
                  selectedProject.ai_scope_policy === 'isolated'
                    ? '隐私隔离项目禁止生成对外同步卡'
                    : '一键生成 30 秒对外同步卡（0 内部编号）'
                }
                onClick={() => setBriefOpen(true)}
              >
                30 秒同步卡
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setDocTaskId('');
                  setDocModalOpen(true);
                }}
              >
                项目文档
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void runAction(
                    'project.archive',
                    { id: selectedProject.id, archived: !archived },
                    {
                      baseVersion: selectedProject.version,
                      toastMessage: archived ? '已恢复项目' : '已归档项目',
                    }
                  )
                }
              >
                {archived ? '恢复项目' : '归档'}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => setConfirmDeleteOpen(true)}
              >
                删除
              </button>
            </div>
          </div>

          <div className="project-detail-title-row" data-quote-boundary="true">
            <h2 className="project-detail-title">
              <QuotableText
                className="select-text"
                entityType="project"
                entityId={selectedProject.id}
                projectId={selectedProject.id}
                field="name"
                version={selectedProject.version}
              >
                {selectedProject.name}
              </QuotableText>
            </h2>
            <div className="toolbar-group detail-hero-main">
              <span className="badge badge-accent">{selectedProject.type || '未分类'}</span>
              <span className="badge badge-info">{selectedProject.stage || '待确认'}</span>
              {selectedProject.risk ? (
                <span className={`badge ${riskBadgeClass(selectedProject.risk)}`}>
                  风险 {selectedProject.risk}
                </span>
              ) : null}
              {selectedProject.priority ? (
                <span className="badge badge-muted">优先级 {selectedProject.priority}</span>
              ) : null}
              {waiting ? (
                <span className="badge badge-waiting">
                  等待中{waitingFor ? ` · ${waitingFor}` : ''}
                </span>
              ) : null}
              {selectedProject.ai_scope_policy === 'isolated' ? (
                <span className="badge badge-muted" title="禁止带入全局 AI 上下文">
                  隐私隔离
                </span>
              ) : null}
              {canShareProjects && selectedProject.visibility === 'shared' ? (
                <span className="badge badge-muted">共享项目</span>
              ) : null}
              {archived ? <span className="badge badge-muted">已归档</span> : null}
            </div>
          </div>

          <div className="toolbar project-detail-meta-row">
            <div className="toolbar-group muted small detail-meta" data-quote-boundary="true">
              {selectedProject.client ? (
                <QuotableText
                  entityType="project"
                  entityId={selectedProject.id}
                  projectId={selectedProject.id}
                  field="client"
                  version={selectedProject.version}
                >
                  {selectedProject.client}
                </QuotableText>
              ) : (
                <span>未填写客户</span>
              )}
              <span>更新于 {shortDate(selectedProject.updated_at || selectedProject.created_at, today)}</span>
            </div>
            <div className="toolbar-group small muted">
              <span>AI 隐私隔离</span>
              <IosSwitch
                checked={selectedProject.ai_scope_policy === 'isolated'}
                ariaLabel="切换项目 AI 隐私隔离"
                onChange={(checked) =>
                  void runAction(
                    'project.update',
                    {
                      id: selectedProject.id,
                      aiScopePolicy: checked ? 'isolated' : 'normal',
                    },
                    {
                      baseVersion: selectedProject.version,
                      toastMessage: checked ? '已开启 AI 隐私隔离' : '已关闭 AI 隐私隔离',
                    }
                  )
                }
              />
            </div>
          </div>
        </section>

        {/* 4-cell Project Info Overview */}
        <div className="info-grid">
          <div className="info-cell">
            <div className="info-cell-label">截止日期</div>
            <div className="info-cell-value tabular-nums">
              <span>{selectedProject.due_date || '未设置'}</span>
              {dueOverdue ? <span className="badge badge-danger">逾期</span> : null}
            </div>
          </div>
          <div className="info-cell">
            <div className="info-cell-label">投标 / 关键截止</div>
            <div className="info-cell-value tabular-nums">{bidDue || '未设置'}</div>
          </div>
          <div className="info-cell">
            <div className="info-cell-label">等待跟进</div>
            <div className="info-cell-value">
              {waiting ? (
                <>
                  <span>{waitingFor || '等待中'}</span>
                  {followUp ? (
                    <span className="muted small tabular-nums">· {followUp}</span>
                  ) : null}
                  {followOverdue ? <span className="badge badge-danger">已逾期</span> : null}
                </>
              ) : (
                '无'
              )}
            </div>
          </div>
          <div className="info-cell">
            <div className="info-cell-label">子任务进度</div>
            <div className="info-cell-value tabular-nums">
              {doneTasksCount} / {projTasks.length} 已完成
            </div>
          </div>
        </div>

        <div className="section-stack">
          {/* Stage Stepper */}
          <section className="card card-pad">
            <div className="card-head">
              <h2>阶段流程</h2>
              <span className="muted small">点击阶段可切换</span>
            </div>
            <div className="stage-stepper">
              {stages.map((st, idx) => {
                const isCur = st === selectedProject.stage;
                const isPast = currentStageIdx >= 0 && idx < currentStageIdx;
                const inner = (
                  <>
                    <span>{st}</span>
                    {idx < stages.length - 1 ? <span aria-hidden="true">›</span> : null}
                  </>
                );
                if (isCur) {
                  return (
                    <span key={st} className="stage-step current" aria-current="step">
                      {inner}
                    </span>
                  );
                }
                return (
                  <button
                    key={st}
                    type="button"
                    className={`stage-step${isPast ? ' done' : ''}`}
                    onClick={() =>
                      void runAction(
                        'project.update_progress',
                        { id: selectedProject.id, stage: st },
                        { baseVersion: selectedProject.version, toastMessage: `阶段已切至「${st}」` }
                      )
                    }
                  >
                    {inner}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Progress & Next Step */}
          <section className="card card-pad">
            <div className="card-head">
              <h2>进展与下一步</h2>
            </div>
            <form className="section-stack" onSubmit={handleSaveProgress}>
              <label className="field" htmlFor="det-prog">
                <span>进展描述</span>
                <VoiceTextarea
                  id="det-prog"
                  rows={3}
                  value={progDraft}
                  onChange={setProgDraft}
                  projectId={selectedProject.id}
                  placeholder="记录当前进展与客户反馈…"
                />
              </label>
              <label className="field" htmlFor="det-stage">
                <span>阶段 · {selectedProject.type || '未分类'}</span>
                <select
                  id="det-stage"
                  className="select"
                  value={stageDraft}
                  onChange={(e) => setStageDraft(e.target.value)}
                >
                  {!stageDraft ? <option value="">待确认</option> : null}
                  {stages.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                  {stageDraft && !stages.includes(stageDraft) ? (
                    <option value={stageDraft}>{stageDraft}</option>
                  ) : null}
                </select>
              </label>
              <label className="field" htmlFor="det-next">
                <span>下一步计划</span>
                <VoiceTextarea
                  id="det-next"
                  rows={2}
                  value={nextStepDraft}
                  onChange={setNextStepDraft}
                  projectId={selectedProject.id}
                  placeholder="明确下一步动作与预期…"
                />
              </label>
              <div className="toolbar">
                <span className="spacer" />
                <button type="submit" className="btn primary">
                  保存进展
                </button>
              </div>
            </form>
          </section>

          {/* Sub-tasks & Modules */}
          <section className="card card-pad">
            <div className="card-head">
              <h2>子任务与模块</h2>
              <button
                type="button"
                className="btn btn-sm primary"
                onClick={() => setSubTaskOpen(true)}
              >
                新增子任务
              </button>
            </div>
            {tasksByModule.length === 0 ? (
              <div className="empty-state">
                <strong>还没有子任务</strong>
              </div>
            ) : (
              <div className="section-stack">
                {tasksByModule.map(([modName, list]) => {
                  const modDone = list.filter((x) => x.status === 'done').length;
                  const modPct = list.length > 0 ? Math.round((modDone * 100) / list.length) : 0;
                  return (
                    <div key={modName} className="module-block">
                      <div className="module-head">
                        <span>
                          {modName}{' '}
                          <span className="muted small">
                            {modDone} / {list.length} 完成
                          </span>
                        </span>
                        <progress className="module-progress" max={100} value={modPct} />
                      </div>
                      <div className="module-body task-list">
                        {list.map((t) => renderSubTaskRow(t))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Markdown Document */}
          <section className="card card-pad">
            <div className="card-head">
              <h2>Markdown 文档</h2>
              <span className="badge badge-muted">版本记录</span>
            </div>
            <div className="section-stack">
              <div className="muted small">每次保存保留上一版</div>
              <div className="toolbar">
                <span className="spacer" />
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    setDocTaskId('');
                    setDocModalOpen(true);
                  }}
                >
                  打开项目文档
                </button>
              </div>
            </div>
          </section>
        </div>

        {/* Confirm Delete Project Modal */}
        {confirmDeleteOpen ? (
          <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="确认删除项目">
            <div className="modal-card">
              <div className="modal-head">
                <h3 className="modal-title">删除项目「{selectedProject.name}」</h3>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setConfirmDeleteOpen(false)}
                  aria-label="关闭"
                >
                  ✕
                </button>
              </div>
              <p className="muted small">
                删除后，子任务、日程与随手记保留为「未关联项目」，可撤销。
              </p>
              <div className="modal-foot">
                <button
                  type="button"
                  className="btn"
                  onClick={() => setConfirmDeleteOpen(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={async () => {
                    await runAction(
                      'project.delete',
                      { id: selectedProject.id },
                      { baseVersion: selectedProject.version, toastMessage: '已删除项目' }
                    );
                    setConfirmDeleteOpen(false);
                    setSelectedProjectId(null);
                  }}
                >
                  确认删除
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Add Sub-task Modal */}
        {subTaskOpen ? (
          <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新增子任务">
            <div className="modal-card">
              <div className="modal-head">
                <h3 className="modal-title">新增子任务</h3>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setSubTaskOpen(false)}
                  aria-label="关闭"
                >
                  ✕
                </button>
              </div>
              <form className="form-grid" onSubmit={handleAddSubTask}>
                <div>
                  <label className="field-label" htmlFor="sub-task-title">
                    任务标题
                  </label>
                  <input
                    id="sub-task-title"
                    className="input"
                    value={subTaskTitle}
                    onChange={(e) => setSubTaskTitle(e.target.value)}
                    placeholder="要做的事…"
                    required
                    autoFocus
                  />
                </div>
                <div className="form-row-2">
                  <div>
                    <label className="field-label" htmlFor="sub-task-module">
                      所属模块（选填）
                    </label>
                    <input
                      id="sub-task-module"
                      className="input"
                      value={subTaskModule}
                      onChange={(e) => setSubTaskModule(e.target.value)}
                      placeholder="如：技术标书 / 商务报价"
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="sub-task-due">
                      截止日期
                    </label>
                    <input
                      id="sub-task-due"
                      className="input tabular-nums"
                      type="date"
                      value={subTaskDue}
                      onChange={(e) => setSubTaskDue(e.target.value)}
                    />
                  </div>
                </div>
                <div className="modal-foot">
                  <button type="button" className="btn" onClick={() => setSubTaskOpen(false)}>
                    取消
                  </button>
                  <button type="submit" className="btn btn-primary">
                    确认新增
                  </button>
                </div>
              </form>
            </div>
          </div>
        ) : null}

        {/* Project Markdown Document Modal */}
        {briefOpen ? (
          <ProjectBriefDrawer
            projectId={selectedProject.id}
            projectName={selectedProject.name}
            onClose={() => setBriefOpen(false)}
          />
        ) : null}

        {docModalOpen ? (
          <DocumentVersionModal
            key={`${selectedProject.id}:${docTaskId}`}
            projectId={selectedProject.id}
            projectName={selectedProject.name}
            taskId={docTaskId || undefined}
            taskTitle={docTask ? docTask.title || '未命名子任务' : undefined}
            onClose={() => {
              setDocModalOpen(false);
              setDocTaskId('');
            }}
            onToast={(message, tone) =>
              showToast(message, tone === 'error' || tone === 'warning' ? tone : 'success')
            }
          />
        ) : null}

        {/* Task Edit Modal inside Project Detail */}
        {editingTask ? (
          <TaskEditModal
            task={editingTask}
            projects={projects}
            onClose={() => setEditingTask(null)}
            onSave={async (patch, baseVersion) => {
              await runAction('task.update', patch, { baseVersion, toastMessage: '子任务已更新' });
            }}
            onDelete={async (id, baseVersion) => {
              await runAction('task.delete', { id }, { baseVersion, toastMessage: '已删除子任务' });
            }}
          />
        ) : null}

        {/* Enterprise Share Members Modal (only active when WB_EDITION=enterprise) */}
        {canShareProjects && shareOpen ? (
          <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="共享成员管理">
            <div className="modal-card">
              <div className="modal-head">
                <h3 className="modal-title">共享成员管理 · {selectedProject.name}</h3>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setShareOpen(false)}
                  aria-label="关闭"
                >
                  ✕
                </button>
              </div>

              <div className="section-stack">
                <div className="inline-row-form">
                  <select
                    className="select select-sm grow"
                    value={shareUserId}
                    onChange={(e) => setShareUserId(e.target.value)}
                    aria-label="选择要共享的成员"
                  >
                    <option value="">选择账号…</option>
                    {directoryUsers.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.displayName} (@{u.username})
                      </option>
                    ))}
                  </select>
                  <select
                    className="select select-sm"
                    value={shareRole}
                    onChange={(e) => setShareRole(e.target.value as 'editor' | 'viewer')}
                    aria-label="共享角色"
                  >
                    <option value="editor">可协作编辑</option>
                    <option value="viewer">仅只读查看</option>
                  </select>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={async () => {
                      if (!shareUserId) {
                        showToast('请先选择账号', 'error');
                        return;
                      }
                      await runAction(
                        'project.share_member',
                        { projectId: selectedProject.id, userId: shareUserId, role: shareRole },
                        { toastMessage: '已添加共享成员' }
                      );
                      const memRes = await apiFetch<{ members: ProjectMemberRow[] }>(
                        `/api/projects/${encodeURIComponent(selectedProject.id)}/members`
                      );
                      setMembers(memRes.members);
                      setShareUserId('');
                    }}
                  >
                    添加
                  </button>
                </div>

                {members.length === 0 ? (
                  <div className="empty-state">尚未共享给其他账号</div>
                ) : (
                  <div className="task-list">
                    {members.map((m) => (
                      <div key={m.userId} className="task-row task-row-v2">
                        <div className="task-main">
                          <div className="task-title">
                            {m.displayName} <span className="muted small">@{m.username}</span>
                          </div>
                          <div className="task-meta">
                            <span className="badge badge-muted">
                              {m.role === 'editor' ? '可编辑' : '只读'}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={async () => {
                            await runAction(
                              'project.share_member',
                              { projectId: selectedProject.id, userId: m.userId, role: null },
                              { toastMessage: '已移除共享成员' }
                            );
                            setMembers((prev) => prev.filter((x) => x.userId !== m.userId));
                          }}
                        >
                          移除
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="modal-foot">
                <button type="button" className="btn" onClick={() => setShareOpen(false)}>
                  完成
                </button>
              </div>
            </div>
          </div>
        ) : null}
        {modalsNode}
      </div>
    );
  }

  // --- PROJECT CENTER TABLE / STAGE BOARD ---
  const renderBoardCard = (p: ProjectItem, draggable: boolean) => {
    const canDrag = draggable && p.canEdit !== false;
    const archived = isProjectArchived(p);
    const due = p.due_date || '';
    const overdue = Boolean(due && due < today && !archived);
    const waiting = isProjectWaiting(p);
    const tone =
      p.risk === '紧急' || p.risk === '高' || overdue
        ? 'danger'
        : waiting
          ? 'waiting'
          : p.priority === '高'
            ? 'accent'
            : 'neutral';
    return (
      <article
        key={p.id}
        data-entity-id={p.id}
        data-quote-boundary="true"
        data-tone={tone}
        draggable={canDrag}
        onMouseOver={
          canDrag
            ? (e) => {
                const target = e.target as HTMLElement | null;
                e.currentTarget.draggable = !Boolean(target?.closest('[data-quote-body]'));
              }
            : undefined
        }
        onMouseLeave={
          canDrag
            ? (e) => {
                e.currentTarget.draggable = canDrag;
              }
            : undefined
        }
        onMouseDown={
          canDrag
            ? (e) => {
                const target = e.target as HTMLElement | null;
                e.currentTarget.draggable = !Boolean(target?.closest('[data-quote-body]'));
              }
            : undefined
        }
        onDragStart={
          canDrag
            ? (e) => {
                if (!shouldInitiateItemDragStart(e.target, e.dataTransfer.types)) return;
                e.dataTransfer.setData('text/plain', p.id);
                e.dataTransfer.effectAllowed = 'move';
                setDraggingId(p.id);
              }
            : undefined
        }
        onDragEnd={
          canDrag
            ? () => {
                setDraggingId(null);
                setDragOverStage(null);
              }
            : undefined
        }
        className={`kanban-card tone-${tone}${draggingId === p.id ? ' dragging' : ''}${
          highlightedId === p.id ? ' pulse-highlight' : ''
        }`}
        onClick={() => {
          if (isSelectionDragClick()) return;
          setSelectedProjectId(p.id);
        }}
      >
        <div className="kanban-card-head">
          <div className="kanban-card-title">
            {p.name ? (
              <QuotableText
                entityType="project"
                entityId={p.id}
                projectId={p.id}
                field="name"
                version={p.version}
              >
                {p.name}
              </QuotableText>
            ) : (
              '未命名项目'
            )}
          </div>
          {canDrag ? (
            <span
              className="kanban-drag-handle"
              data-drag-handle="kanban-card"
              aria-label="拖动切换项目阶段"
              title="拖动切换项目阶段"
              onClick={(e) => e.stopPropagation()}
            >
              <GripIcon size={14} />
            </span>
          ) : null}
        </div>
        {p.client ? (
          <div className="kanban-card-client">
            <QuotableText
              entityType="project"
              entityId={p.id}
              projectId={p.id}
              field="client"
              version={p.version}
            >
              {p.client}
            </QuotableText>
          </div>
        ) : null}
        <div className="kanban-card-meta">
          {p.risk ? <span className={`badge ${riskBadgeClass(p.risk)}`}>{p.risk}</span> : null}
          {waiting ? <span className="badge badge-waiting">等待反馈</span> : null}
          {due ? (
            <span className={`badge ${overdue ? 'badge-danger' : 'badge-muted'}`}>
              {shortDate(due, today)}
              {overdue ? ' 逾期' : ''}
            </span>
          ) : null}
          {archived ? <span className="badge badge-muted">已归档</span> : null}
          {draggable && p.canEdit === false ? (
            <span className="badge badge-muted">仅查看权限</span>
          ) : null}
        </div>
        <div className="kanban-card-progress">
          {p.progress_summary ? (
            <QuotableText
              entityType="project"
              entityId={p.id}
              projectId={p.id}
              field="progress_summary"
              version={p.version}
            >
              {p.progress_summary}
            </QuotableText>
          ) : p.next_step ? (
            <QuotableText
              entityType="project"
              entityId={p.id}
              projectId={p.id}
              field="next_step"
              version={p.version}
            >
              {p.next_step}
            </QuotableText>
          ) : (
            '暂无进展描述'
          )}
        </div>
      </article>
    );
  };

  const renderProjectRow = (p: ProjectItem) => {
    const archived = isProjectArchived(p);
    const stageOpts = stagesOfProjectType(p.type, settings.stage_templates);
    const waiting = isProjectWaiting(p);
    const waitingFor = projectWaitingFor(p);
    const due = p.due_date || '';
    const overdue = Boolean(due && due < today && !archived);
    const bidDue = projectBidDue(p);
    const nextFollow = projectFollowUp(p);
    const followOverdue = Boolean(nextFollow && nextFollow < today && waiting);
    return (
      <tr
        key={p.id}
        data-entity-id={p.id}
        data-quote-boundary="true"
        className={`hover-host${highlightedId === p.id ? ' pulse-highlight' : ''}`}
      >
        <td>
          <button
            type="button"
            className="task-group-link project-link"
            onClick={() => {
              if (isSelectionDragClick()) return;
              setSelectedProjectId(p.id);
            }}
          >
            {p.name ? (
              <QuotableText
                className="select-text"
                entityType="project"
                entityId={p.id}
                projectId={p.id}
                field="name"
                version={p.version}
              >
                {p.name}
              </QuotableText>
            ) : (
              '未命名项目'
            )}
          </button>
          <div className="muted small cell-sub cell-sub-flex">
            {p.client ? (
              <QuotableText
                entityType="project"
                entityId={p.id}
                projectId={p.id}
                field="client"
                version={p.version}
              >
                {p.client}
              </QuotableText>
            ) : (
              <span>未填写客户</span>
            )}
            {archived ? <span className="badge badge-muted">已归档</span> : null}
            {p.ai_scope_policy === 'isolated' ? (
              <span className="badge badge-muted">隐私隔离</span>
            ) : null}
            {canShareProjects && p.visibility === 'shared' ? (
              <span className="badge badge-muted">共享</span>
            ) : null}
          </div>
        </td>
        <td>
          <div className="muted small">{p.type || '未分类'}</div>
          <select
            className="stage-select"
            value={p.stage || ''}
            aria-label={`切换项目阶段：${p.name}`}
            onChange={(e) => void handleChangeStage(p, e.target.value)}
          >
            {!p.stage ? <option value="">待确认</option> : null}
            {p.stage && !stageOpts.includes(p.stage) ? (
              <option value={p.stage}>{p.stage}</option>
            ) : null}
            {stageOpts.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </td>
        <td className="col-risk-wait">
          <div className="task-meta">
            {p.risk ? (
              <span className={`badge ${riskBadgeClass(p.risk)}`}>{p.risk}</span>
            ) : (
              <span className="badge badge-muted">未评估</span>
            )}
            {waiting ? (
              <span className="badge badge-waiting">
                等待{waitingFor ? ` · ${waitingFor}` : ''}
              </span>
            ) : null}
            {p.priority === '高' ? <span className="badge badge-warn">高优先</span> : null}
          </div>
        </td>
        <td className="cell-progress">
          <div className="proj-progress-summary">
            {p.progress_summary ? (
              <QuotableText
                entityType="project"
                entityId={p.id}
                projectId={p.id}
                field="progress_summary"
                version={p.version}
              >
                {p.progress_summary}
              </QuotableText>
            ) : p.next_step ? (
              <QuotableText
                entityType="project"
                entityId={p.id}
                projectId={p.id}
                field="next_step"
                version={p.version}
              >
                {p.next_step}
              </QuotableText>
            ) : (
              '暂无进展描述'
            )}
          </div>
          {p.next_step && p.progress_summary ? (
            <div className="proj-next-step-line">
              <span className="proj-next-step-tag">下一步</span>
              <QuotableText
                className="proj-next-step-text"
                entityType="project"
                entityId={p.id}
                projectId={p.id}
                field="next_step"
                version={p.version}
              >
                {p.next_step}
              </QuotableText>
            </div>
          ) : null}
        </td>
        <td>
          <div className="task-meta">
            {due ? (
              <span className={`badge ${overdue ? 'badge-danger' : 'badge-muted'}`}>
                止 {shortDate(due, today)}
                {overdue ? ' 逾期' : ''}
              </span>
            ) : null}
            {bidDue ? (
              <span className="badge badge-muted">标 {shortDate(bidDue, today)}</span>
            ) : null}
            {nextFollow ? (
              <span className={`badge ${followOverdue ? 'badge-danger' : 'badge-muted'}`}>
                跟 {shortDate(nextFollow, today)}
                {followOverdue ? ' · 逾期' : ''}
              </span>
            ) : null}
            {!due && !bidDue && !nextFollow ? <span className="muted small">—</span> : null}
          </div>
        </td>
        <td>
          <span className="muted small tabular-nums">
            {shortDate(p.updated_at || p.created_at, today)}
          </span>
        </td>
        <td>
          <div className="task-actions row-actions">
            <button type="button" className="btn btn-sm" onClick={() => setSelectedProjectId(p.id)}>
              编辑
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setDocTaskId('');
                setDocModalOpen(true);
                setSelectedProjectId(p.id);
              }}
            >
              文档
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setDeleteTarget(p)}
            >
              删除
            </button>
          </div>
        </td>
      </tr>
    );
  };

  const renderProjectMobileCard = (p: ProjectItem) => {
    const archived = isProjectArchived(p);
    const waiting = isProjectWaiting(p);
    const waitingFor = projectWaitingFor(p);
    const due = p.due_date || '';
    const overdue = Boolean(due && due < today && !archived);
    const nextFollow = projectFollowUp(p);
    const followOverdue = Boolean(nextFollow && nextFollow < today && waiting);
    const openTaskCount = openTaskCountByProject.get(p.id) ?? 0;
    return (
      <article
        key={p.id}
        className="card card-pad project-mobile-card"
        data-entity-id={p.id}
        data-quote-boundary="true"
      >
        <div className="project-mobile-head">
          <button
            type="button"
            className="project-mobile-name"
            onClick={() => {
              if (isSelectionDragClick()) return;
              setSelectedProjectId(p.id);
            }}
          >
            {p.name ? (
              <QuotableText
                className="select-text"
                entityType="project"
                entityId={p.id}
                projectId={p.id}
                field="name"
                version={p.version}
              >
                {p.name}
              </QuotableText>
            ) : (
              '未命名项目'
            )}
          </button>
          <span className="badge badge-muted">{p.stage || '待确认'}</span>
        </div>
        <div className="project-mobile-meta">
          {p.client ? (
            <QuotableText
              entityType="project"
              entityId={p.id}
              projectId={p.id}
              field="client"
              version={p.version}
            >
              {p.client}
            </QuotableText>
          ) : (
            <span>未填写客户</span>
          )}
          <span>{p.type || '未分类'}</span>
          {p.ai_scope_policy === 'isolated' ? (
            <span className="badge badge-muted">隐私隔离</span>
          ) : null}
          {archived ? <span className="badge badge-muted">已归档</span> : null}
          {canShareProjects && p.visibility === 'shared' ? (
            <span className="badge badge-muted">共享</span>
          ) : null}
        </div>
        <div className="project-mobile-badges">
          {p.risk ? (
            <span className={`badge ${riskBadgeClass(p.risk)}`}>{p.risk}</span>
          ) : (
            <span className="badge badge-muted">未评估</span>
          )}
          {waiting ? (
            <span className="badge badge-waiting">
              等待{waitingFor ? ` · ${waitingFor}` : ''}
            </span>
          ) : null}
          {p.priority === '高' ? <span className="badge badge-warn">高优先</span> : null}
        </div>
        {p.progress_summary || p.next_step ? (
          <div className="project-mobile-progress">
            <div>
              {p.progress_summary ? (
                <QuotableText
                  entityType="project"
                  entityId={p.id}
                  projectId={p.id}
                  field="progress_summary"
                  version={p.version}
                >
                  {p.progress_summary}
                </QuotableText>
              ) : (
                <QuotableText
                  entityType="project"
                  entityId={p.id}
                  projectId={p.id}
                  field="next_step"
                  version={p.version}
                >
                  {p.next_step}
                </QuotableText>
              )}
            </div>
            {p.progress_summary && p.next_step ? (
              <div className="muted small">
                下一步：
                <QuotableText
                  entityType="project"
                  entityId={p.id}
                  projectId={p.id}
                  field="next_step"
                  version={p.version}
                >
                  {p.next_step}
                </QuotableText>
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="project-mobile-foot">
          <div className="project-mobile-dates">
            {due ? (
              <span className={`badge ${overdue ? 'badge-danger' : 'badge-muted'}`}>
                止 {shortDate(due, today)}
                {overdue ? ' 逾期' : ''}
              </span>
            ) : null}
            {nextFollow ? (
              <span className={`badge ${followOverdue ? 'badge-danger' : 'badge-muted'}`}>
                跟 {shortDate(nextFollow, today)}
                {followOverdue ? ' · 逾期' : ''}
              </span>
            ) : null}
            <span className="muted small">待办 {openTaskCount}</span>
          </div>
          <div className="project-mobile-actions">
            <button type="button" className="btn btn-sm" onClick={() => setSelectedProjectId(p.id)}>
              详情
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setDocTaskId('');
                setDocModalOpen(true);
                setSelectedProjectId(p.id);
              }}
            >
              文档
            </button>
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className="section-stack">
      {viewMode === 'table' ? (
        <>
          <div className="toolbar filter-bar-6 toolbar-primary">
            <div className="search-input-wrap">
              <input
                className="search-input"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索项目、客户、进展…"
                aria-label="搜索项目"
              />
            </div>
            <select
              className="select"
              value={typeFilter}
              onChange={(e) => {
                setTypeFilter(e.target.value);
                setStageFilter('');
              }}
              aria-label="按类型筛选"
            >
              <option value="">全部类型</option>
              {projectTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <select
              className="select"
              value={stageFilter}
              onChange={(e) => setStageFilter(e.target.value)}
              aria-label="按阶段筛选"
            >
              <option value="">全部阶段</option>
              {stageFilterOptions.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <select
              className="select"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortBy)}
              aria-label="排序字段"
            >
              <option value="updatedAt">按更新时间</option>
              <option value="due">按截止日</option>
              <option value="bidDue">按投标截止</option>
              <option value="name">按名称</option>
              <option value="risk">按风险</option>
              <option value="priority">按优先级</option>
              <option value="stage">按阶段</option>
            </select>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
              title="切换排序方向"
            >
              {sortDir === 'asc' ? '↑ 升序' : '↓ 降序'}
            </button>
            <button
              type="button"
              className={`btn btn-sm toolbar-filter-btn${moreOpen || activeAdvCount ? ' active' : ''}`}
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              更多筛选{activeAdvCount ? ` · ${activeAdvCount}` : ''}
            </button>
            <span className="spacer" />
            <span className="muted small tabular-nums toolbar-count">
              共 {filteredProjects.length} / {projects.length}
            </span>
          </div>

          {moreOpen ? (
            <div className="card card-pad toolbar toolbar-drawer">
              <div className="toolbar-group">
                <span className="muted small">风险</span>
                <select
                  className="select select-sm"
                  value={riskFilter}
                  onChange={(e) => setRiskFilter(e.target.value)}
                  aria-label="按风险筛选"
                >
                  <option value="">全部风险</option>
                  {RISK_VALUES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
                <span className="muted small">分组</span>
                <select
                  className="select select-sm"
                  value={groupBy}
                  onChange={(e) => setGroupBy(e.target.value as GroupBy)}
                  aria-label="分组方式"
                >
                  <option value="none">不分组</option>
                  <option value="risk">按风险分组</option>
                  <option value="waiting">按等待状态分组</option>
                  <option value="type">按类型分组</option>
                </select>
                <label className="toolbar-group small muted">
                  <input
                    type="checkbox"
                    checked={showArchived}
                    onChange={(e) => setShowArchived(e.target.checked)}
                    aria-label="显示已归档"
                  />
                  <span>显示已归档</span>
                </label>
                {hasAnyFilter ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={resetFilters}
                  >
                    重置筛选
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="card table-scroll table-wrap projects-table-desktop">
            <table className="data-table">
              <thead>
                <tr>
                  <th>项目</th>
                  <th>类型 / 阶段</th>
                  <th className="col-risk-wait">风险 / 等待</th>
                  <th>进展与下一步</th>
                  <th>截止 / 跟进</th>
                  <th>更新于</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredProjects.length === 0 ? (
                  <tr>
                    <td colSpan={7}>
                      <div className="empty-state">
                        <strong>{projects.length ? '没有符合筛选条件的项目' : '还没有项目'}</strong>
                      </div>
                    </td>
                  </tr>
                ) : (
                  tableGroups.map((grp) => (
                    <React.Fragment key={grp.key}>
                      {grp.label ? (
                        <tr className="group-row">
                          <td colSpan={7}>
                            <strong>
                              {grp.label} · {grp.items.length} 个项目
                            </strong>
                          </td>
                        </tr>
                      ) : null}
                      {grp.items.map((p) => renderProjectRow(p))}
                    </React.Fragment>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="projects-cards-mobile" data-projects-mobile-cards="true">
            {filteredProjects.length === 0 ? (
              <div className="card card-pad">
                <div className="empty-state">
                  <strong>{projects.length ? '没有符合筛选条件的项目' : '还没有项目'}</strong>
                </div>
              </div>
            ) : (
              tableGroups.map((grp) => (
                <React.Fragment key={grp.key}>
                  {grp.label ? (
                    <div className="project-mobile-group">
                      {grp.label} · {grp.items.length} 个项目
                    </div>
                  ) : null}
                  {grp.items.map((p) => renderProjectMobileCard(p))}
                </React.Fragment>
              ))
            )}
          </div>
        </>
      ) : (
        <>
          <div className="toolbar">
            <div className="toolbar-group">
              <button
                type="button"
                className={`tab-btn${boardMode === 'stage' ? ' active' : ''}`}
                onClick={() => {
                  setBoardMode('stage');
                  setDragOverStage(null);
                }}
              >
                阶段看板
              </button>
              <button
                type="button"
                className={`tab-btn${boardMode === 'risk' ? ' active' : ''}`}
                onClick={() => {
                  setBoardMode('risk');
                  setBoardType('all');
                  setDragOverStage(null);
                }}
              >
                风险与等待
              </button>
            </div>
            <div className="toolbar-group">
              <select
                className="select select-sm"
                value={boardMode === 'stage' ? effectiveBoardType : boardType || 'all'}
                onChange={(e) => setBoardType(e.target.value)}
                aria-label="按项目类型筛选看板"
              >
                {boardMode === 'risk' ? <option value="all">全部类型</option> : null}
                {projectTypes.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <label className="toolbar-group small muted">
                <input
                  type="checkbox"
                  checked={boardArchived}
                  onChange={(e) => setBoardArchived(e.target.checked)}
                  aria-label="显示已归档项目"
                />
                <span>显示已归档</span>
              </label>
            </div>
            <span className="spacer" />
            <span className="muted small">
              {boardMode === 'stage'
                ? '拖动抓手或卡片空白处切换阶段 · 左右滑动查看更多'
                : '此视图仅查看，切换阶段请用阶段看板'}
            </span>
          </div>

          <div className="kanban-board kanban-grid" tabIndex={0} aria-label="阶段看板">
            {(boardMode === 'stage' ? stageColumns : riskColumns).map((col) => {
              const isStageMode = boardMode === 'stage';
              const canDrop = isStageMode && col.droppable;
              const empty = col.items.length === 0;
              return (
                <section
                  key={col.key}
                  data-stage={col.key}
                  className={`kanban-col${canDrop && dragOverStage === col.key ? ' is-drag-over' : ''}${
                    empty ? ' is-empty' : ''
                  }`}
                  onDragOver={
                    canDrop
                      ? (e) => {
                          e.preventDefault();
                          if (dragOverStage !== col.key) setDragOverStage(col.key);
                        }
                      : undefined
                  }
                  onDragLeave={
                    canDrop
                      ? (e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            setDragOverStage(null);
                          }
                        }
                      : undefined
                  }
                  onDrop={
                    canDrop
                      ? (e) => {
                          setDragOverStage(null);
                          setDraggingId(null);
                          void handleDropStage(col.key, e);
                        }
                      : undefined
                  }
                >
                  <div className="kanban-col-head">
                    <span>{col.label}</span>
                    <span className="kanban-count">{col.items.length}</span>
                  </div>
                  {empty ? (
                    <div className="kanban-empty">暂无项目</div>
                  ) : (
                    col.items.map((p) => renderBoardCard(p, isStageMode))
                  )}
                </section>
              );
            })}
          </div>

          {pendingProjects.length > 0 ? (
            <details className="pending-projects" open>
              <summary>待确认阶段 · {pendingProjects.length}</summary>
              {pendingProjects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setSelectedProjectId(p.id)}
                >
                  {p.name || '未命名项目'}
                </button>
              ))}
            </details>
          ) : null}
        </>
      )}

      {deleteTarget ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="确认删除项目">
          <div className="modal-card">
            <div className="modal-head">
              <h3 className="modal-title">删除项目「{deleteTarget.name}」</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setDeleteTarget(null)}
                aria-label="关闭"
              >
                ✕
              </button>
            </div>
            <p className="muted small">
              删除后，子任务、日程与随手记保留为「未关联项目」，可撤销。
            </p>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => setDeleteTarget(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={async () => {
                  const target = deleteTarget;
                  setDeleteTarget(null);
                  await runAction(
                    'project.delete',
                    { id: target.id },
                    { baseVersion: target.version, toastMessage: '已删除项目' }
                  );
                }}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {modalsNode}
    </div>
  );
}
