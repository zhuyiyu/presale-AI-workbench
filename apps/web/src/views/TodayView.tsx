import React, { useEffect, useMemo, useRef, useState } from 'react';
import { normalizeWorkSchedulePrefs, stagesOfProjectType } from '@workbench/shared';
import { FollowupDraftModal } from '../components/FollowupDraftModal';
import { QuotableText } from '../components/QuotableText';
import { TaskEditModal } from '../components/TaskEditModal';
import { VoiceTextarea } from '../components/VoiceInput';
import { addDaysYmdLocal, apiFetch, todayYmdLocal } from '../lib/api';
import {
  computeFreeSlots,
  findCurrentTimelineEventId,
  isTimelineEventPast,
  sortTodayTimeline,
} from '../lib/today-timeline';
import type { ProjectItem, TaskItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';

/* ------------------------------------------------------------------ */
/* Modals (module-level so their drafts reset on every open)           */
/* ------------------------------------------------------------------ */

function NewTaskModal({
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || saving) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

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
        { toastMessage: '已新增任务' }
      );
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新增任务">
      <div className="modal-card">
        <div className="modal-head">
          <h3 className="modal-title">新增任务</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <form className="form-grid" onSubmit={submit}>
          <div>
            <label className="field-label" htmlFor="nt-title">
              任务标题
            </label>
            <input
              id="nt-title"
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
              <label className="field-label" htmlFor="nt-project">
                所属项目
              </label>
              <select
                id="nt-project"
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
              <label className="field-label" htmlFor="nt-priority">
                优先级
              </label>
              <select
                id="nt-priority"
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
              <label className="field-label" htmlFor="nt-due">
                截止日期
              </label>
              <input
                id="nt-due"
                className="input tabular-nums"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="nt-follow">
                跟进日期
              </label>
              <input
                id="nt-follow"
                className="input tabular-nums"
                type="date"
                value={followUpDate}
                onChange={(e) => setFollowUpDate(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="nt-status">
                状态
              </label>
              <select
                id="nt-status"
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
              <label className="field-label" htmlFor="nt-waiting">
                等待对象
              </label>
              <input
                id="nt-waiting"
                className="input"
                value={waitingFor}
                onChange={(e) => setWaitingFor(e.target.value)}
                placeholder="如：客户王工"
              />
            </div>
          ) : null}
          <div>
            <label className="field-label" htmlFor="nt-note">
              备注
            </label>
            <VoiceTextarea
              id="nt-note"
              rows={3}
              value={note}
              onChange={setNote}
              projectId={projectId || null}
              placeholder="选填"
            />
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

function NewProjectModal({ onClose }: { onClose: () => void }) {
  const { runAction, projectTypes, settings } = useWorkbench();
  const [name, setName] = useState('');
  const [client, setClient] = useState('');
  const [type, setType] = useState<string>(projectTypes[0] ?? '通用项目');
  const [priority, setPriority] = useState('中');
  const [risk, setRisk] = useState('低');
  const [dueDate, setDueDate] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || saving) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      await runAction(
        'project.create',
        {
          name: name.trim(),
          client: client.trim(),
          type,
          stage: stagesOfProjectType(type, settings.stage_templates)[0] ?? '进行中',
          priority,
          risk,
          dueDate,
        },
        { toastMessage: '已创建项目' }
      );
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新建项目">
      <div className="modal-card">
        <div className="modal-head">
          <h3 className="modal-title">新建项目</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <form className="form-grid" onSubmit={submit}>
          <div>
            <label className="field-label" htmlFor="np-name">
              项目名称
            </label>
            <input
              id="np-name"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：某医院双活存储扩容"
              required
              autoFocus
            />
          </div>
          <div className="form-row-2">
            <div>
              <label className="field-label" htmlFor="np-client">
                客户名称
              </label>
              <input
                id="np-client"
                className="input"
                value={client}
                onChange={(e) => setClient(e.target.value)}
                placeholder="选填"
              />
            </div>
            <div>
              <label className="field-label" htmlFor="np-type">
                业务类型
              </label>
              <select
                id="np-type"
                className="select"
                value={type}
                onChange={(e) => setType(e.target.value)}
              >
                {projectTypes.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="form-row-3">
            <div>
              <label className="field-label" htmlFor="np-prio">
                优先级
              </label>
              <select
                id="np-prio"
                className="select"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              >
                <option value="高">高</option>
                <option value="中">中</option>
                <option value="低">低</option>
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="np-risk">
                风险
              </label>
              <select
                id="np-risk"
                className="select"
                value={risk}
                onChange={(e) => setRisk(e.target.value)}
              >
                <option value="低">低</option>
                <option value="中">中</option>
                <option value="高">高</option>
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="np-due">
                截止日期
              </label>
              <input
                id="np-due"
                className="input tabular-nums"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              确认创建
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function AddEventModal({
  projects,
  today,
  onClose,
}: {
  projects: ProjectItem[];
  today: string;
  onClose: () => void;
}) {
  const { runAction } = useWorkbench();
  const [title, setTitle] = useState('');
  const [date, setDate] = useState(today);
  const [allDay, setAllDay] = useState(false);
  const [startTime, setStartTime] = useState('09:00');
  const [endTime, setEndTime] = useState('10:00');
  const [projectId, setProjectId] = useState('');
  const [location, setLocation] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || saving) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      await runAction(
        'event.create',
        {
          title: title.trim(),
          startDate: date,
          endDate: date,
          startTime: allDay ? '' : startTime,
          endTime: allDay ? '' : endTime,
          allDay,
          category: 'meeting',
          projectId: projectId || null,
          location: location.trim(),
          rrule: '',
        },
        { toastMessage: '已创建日程' }
      );
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="记日程">
      <div className="modal-card">
        <div className="modal-head">
          <h3 className="modal-title">记日程</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <form className="form-grid" onSubmit={submit}>
          <div>
            <label className="field-label" htmlFor="ev-title">
              日程标题
            </label>
            <input
              id="ev-title"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：客户方案评审会"
              required
              autoFocus
            />
          </div>
          <div className="form-row-3">
            <div>
              <label className="field-label" htmlFor="ev-date">
                日期
              </label>
              <input
                id="ev-date"
                className="input tabular-nums"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label" htmlFor="ev-start">
                开始
              </label>
              <input
                id="ev-start"
                className="input tabular-nums"
                type="time"
                value={startTime}
                disabled={allDay}
                onChange={(e) => setStartTime(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="ev-end">
                结束
              </label>
              <input
                id="ev-end"
                className="input tabular-nums"
                type="time"
                value={endTime}
                disabled={allDay}
                onChange={(e) => setEndTime(e.target.value)}
              />
            </div>
          </div>
          <label className="toolbar-group small muted">
            <input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} />
            <span>全天日程</span>
          </label>
          <div className="form-row-2">
            <div>
              <label className="field-label" htmlFor="ev-project">
                关联项目
              </label>
              <select
                id="ev-project"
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
              <label className="field-label" htmlFor="ev-location">
                地点 / 会议方式
              </label>
              <input
                id="ev-location"
                className="input"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="选填"
              />
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              确认创建
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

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

interface FocusEntry {
  taskId: string;
  locked: boolean;
}

function parseFocusItems(settings: Record<string, unknown>, date: string): FocusEntry[] {
  const focus = settings.focus;
  if (!focus || typeof focus !== 'object' || Array.isArray(focus)) return [];
  const day = (focus as Record<string, unknown>)[date];
  if (!day) return [];
  const items = Array.isArray(day)
    ? day
    : day && typeof day === 'object' && Array.isArray((day as Record<string, unknown>).items)
      ? ((day as Record<string, unknown>).items as unknown[])
      : [];
  const out: FocusEntry[] = [];
  for (const item of items) {
    if (typeof item === 'string') out.push({ taskId: item, locked: false });
    else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (typeof rec.taskId === 'string') out.push({ taskId: rec.taskId, locked: Boolean(rec.locked) });
    }
  }
  return out;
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

function smartGroupOf(p: ProjectItem, today: string, staleDays: number): string {
  if (p.status === 'archived') return 'archived';
  const due = p.due_date || '';
  if (p.risk === '紧急' || (due && due < today)) return 'urgent';
  if (p.risk === '高') return 'risk';
  if (isProjectWaiting(p)) return 'waiting';
  const updated = (p.updated_at || p.created_at || '').slice(0, 10);
  if (updated && diffDays(today, updated) > staleDays) return 'stale';
  return 'normal';
}

function focusEligibleTasks(
  tasks: TaskItem[],
  entries: FocusEntry[],
  projectMap: Map<string, ProjectItem>,
  today: string
): TaskItem[] {
  const existing = new Set(entries.map((it) => it.taskId));
  return tasks
    .filter(
      (t) =>
        t.status !== 'done' &&
        t.status !== 'cancelled' &&
        !existing.has(t.id) &&
        (!t.project_id || projectMap.has(t.project_id))
    )
    .sort((a, b) => {
      const ad = taskDue(a);
      const bd = taskDue(b);
      const ao = ad && ad < today ? 0 : ad ? 1 : 2;
      const bo = bd && bd < today ? 0 : bd ? 1 : 2;
      if (ao !== bo) return ao - bo;
      if (ad && bd && ad !== bd) return ad < bd ? -1 : 1;
      const ap = PRIORITY_RANK[a.priority] ?? 9;
      const bp = PRIORITY_RANK[b.priority] ?? 9;
      return ap - bp;
    });
}

interface SentinelChipItem {
  kind: 'overdue' | 'followup' | 'near' | 'stale';
  entity: 'task' | 'project';
  id: string;
  title: string;
  meta: string;
}

interface SentinelResult {
  staleDays: number;
  nearDueDays: number;
  total: number;
  overdueTasks: SentinelChipItem[];
  overdueFollowUps: SentinelChipItem[];
  nearDueNoTasks: SentinelChipItem[];
  staleProjects: SentinelChipItem[];
}

function computeSentinel(
  tasks: TaskItem[],
  projects: ProjectItem[],
  today: string,
  staleDays: number,
  nearDueDays: number
): SentinelResult {
  const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  const openByProject = new Map<string, number>();
  for (const t of openTasks) {
    if (t.project_id) openByProject.set(t.project_id, (openByProject.get(t.project_id) ?? 0) + 1);
  }
  const overdueTasks: SentinelChipItem[] = [];
  const overdueFollowUps: SentinelChipItem[] = [];
  const nearDueNoTasks: SentinelChipItem[] = [];
  const staleProjects: SentinelChipItem[] = [];

  for (const p of projects) {
    if (p.status === 'archived' || p.status === 'paused') continue;
    const follow = projectFollowUp(p);
    if (follow && follow < today) {
      overdueFollowUps.push({
        kind: 'followup',
        entity: 'project',
        id: p.id,
        title: p.name || '未命名项目',
        meta: `跟进逾期 ${diffDays(today, follow)} 天`,
      });
    }
    const updated = (p.updated_at || p.created_at || '').slice(0, 10);
    if (updated && diffDays(today, updated) > staleDays) {
      staleProjects.push({
        kind: 'stale',
        entity: 'project',
        id: p.id,
        title: p.name || '未命名项目',
        meta: `${diffDays(today, updated)} 天未更新`,
      });
    }
    const nearDates: Array<{ label: string; date: string }> = [];
    if (p.due_date) nearDates.push({ label: '截止', date: p.due_date });
    const bid = projectBidDue(p);
    if (bid) nearDates.push({ label: '投标', date: bid });
    for (const nd of nearDates) {
      const left = diffDays(nd.date, today);
      if (left >= 0 && left <= nearDueDays && (openByProject.get(p.id) ?? 0) === 0) {
        nearDueNoTasks.push({
          kind: 'near',
          entity: 'project',
          id: p.id,
          title: p.name || '未命名项目',
          meta: `${left === 0 ? '今天' : `${left} 天后`}${nd.label} · 无关联待办`,
        });
        break;
      }
    }
  }

  for (const t of openTasks) {
    const follow = taskFollowUp(t);
    if (follow && follow < today) {
      overdueFollowUps.push({
        kind: 'followup',
        entity: 'task',
        id: t.id,
        title: t.title || '未命名任务',
        meta: `跟进逾期 ${diffDays(today, follow)} 天`,
      });
    }
    const due = taskDue(t);
    if (due && due < today && t.status !== 'waiting') {
      overdueTasks.push({
        kind: 'overdue',
        entity: 'task',
        id: t.id,
        title: t.title || '未命名任务',
        meta: `逾期 ${diffDays(today, due)} 天`,
      });
    }
  }

  return {
    staleDays,
    nearDueDays,
    total: overdueTasks.length + overdueFollowUps.length + nearDueNoTasks.length + staleProjects.length,
    overdueTasks,
    overdueFollowUps,
    nearDueNoTasks,
    staleProjects,
  };
}

/* ------------------------------------------------------------------ */
/* View                                                                */
/* ------------------------------------------------------------------ */

export function TodayView() {
  const {
    projects,
    tasks,
    events,
    settings,
    highlightedId,
    focusLocateTarget,
    globalModal,
    setGlobalModal,
    runAction,
    refreshAll,
    refreshSlice,
    setActiveView,
    setSelectedProjectId,
    setAssistantOpen,
    setAssistantDraftPrefill,
    setAssistantFocusRound,
    setFocusedEntity,
    eodReadyNotice,
    dismissEodReadyNotice,
    showToast,
  } = useWorkbench();

  const today = todayYmdLocal();
  const tomorrow = addDaysYmdLocal(today, 1);
  const [editingTask, setEditingTask] = useState<TaskItem | null>(null);
  const [followupTask, setFollowupTask] = useState<TaskItem | null>(null);
  const [smartTop3Busy, setSmartTop3Busy] = useState(false);
  const [waitingDrafts, setWaitingDrafts] = useState<Record<string, { who: string; date: string }>>({});
  const [seeding, setSeeding] = useState(false);
  const [eventOpen, setEventOpen] = useState(false);
  const [pickValue, setPickValue] = useState('');
  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null);
  const [focusSectionHighlight, setFocusSectionHighlight] = useState(false);

  const eodOpen = globalModal === 'eod_summary';

  useEffect(() => {
    if (!focusLocateTarget) return;
    setFocusSectionHighlight(!focusLocateTarget.taskId);
    const scrollTimer = window.setTimeout(() => {
      const tid = focusLocateTarget.taskId;
      const el = tid ? document.querySelector(`[data-entity-id="${CSS.escape(tid)}"]`) : null;
      (el ?? document.getElementById('today-sec-focus'))?.scrollIntoView({ behavior: 'smooth', block: el ? 'center' : 'start' });
    }, 80);
    const clearTimer = window.setTimeout(() => setFocusSectionHighlight(false), 2400);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [focusLocateTarget]);

  useEffect(() => {
    if (!eodOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      setGlobalModal(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [eodOpen, setGlobalModal]);
  const editingTaskId = editingTask?.id ?? null;

  // WP2.1: expose the focused task to the AI assistant's uiContext
  useEffect(() => {
    if (editingTaskId) setFocusedEntity({ type: 'task', id: editingTaskId });
    else setFocusedEntity(null);
    return () => setFocusedEntity(null);
  }, [editingTaskId, setFocusedEntity]);
  const reminders = (settings.reminders as Record<string, number> | undefined) ?? {};
  const staleDays = Number(reminders.staleDays ?? 7);
  const nearDueDays = Number(reminders.nearDueDays ?? 3);

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const openTasks = useMemo(
    () => tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled'),
    [tasks]
  );

  const focusEntries = useMemo<FocusEntry[]>(() => {
    const stored = parseFocusItems(settings, today).filter((it) => taskMap.has(it.taskId));
    const valid: FocusEntry[] = stored.map((it) => ({ ...it }));
    const seen = new Set(valid.map((it) => it.taskId));
    for (const t of tasks) {
      if (t.pinned_top3_date === today && !seen.has(t.id)) {
        valid.push({ taskId: t.id, locked: valid.length === 0 });
        seen.add(t.id);
      }
    }
    return valid.slice(0, 3);
  }, [settings, today, tasks, taskMap]);

  const focusIds = useMemo(() => new Set(focusEntries.map((it) => it.taskId)), [focusEntries]);
  const canPinFocus = focusEntries.length < 3;

  const dueTasks = useMemo(
    () =>
      openTasks
        .filter((t) => {
          const due = taskDue(t);
          return Boolean(due && due <= today && t.status !== 'waiting');
        })
        .sort((a, b) => compareTasksByUrgency(a, b, 'all')),
    [openTasks, today]
  );

  const remainingDue = useMemo(
    () => dueTasks.filter((t) => !focusIds.has(t.id)),
    [dueTasks, focusIds]
  );

  const waitingTasks = useMemo(
    () =>
      openTasks
        .filter((t) => {
          const follow = taskFollowUp(t);
          return t.status === 'waiting' || Boolean(follow && follow <= today);
        })
        .sort((a, b) => compareTasksByUrgency(a, b, 'waiting')),
    [openTasks, today]
  );

  const unscheduledTasks = useMemo(
    () =>
      openTasks
        .filter(
          (t) =>
            !focusIds.has(t.id) &&
            !taskDue(t) &&
            !taskScheduled(t) &&
            t.status !== 'waiting' &&
            !taskFollowUp(t)
        )
        .sort((a, b) => compareTasksByUrgency(a, b, 'all')),
    [openTasks, focusIds]
  );

  const todayTimeline = useMemo(
    () => sortTodayTimeline(events.filter((ev) => ev.startDate <= today && ev.endDate >= today)),
    [events, today]
  );

  const activeProjects = useMemo(
    () => projects.filter((p) => p.status !== 'archived'),
    [projects]
  );

  const isEmptyWorkspace = projects.length === 0 && tasks.length === 0;

  /* ---- Risk sentinel ---- */
  const sentinel = useMemo(
    () => computeSentinel(tasks, projects, today, staleDays, nearDueDays),
    [tasks, projects, today, staleDays, nearDueDays]
  );

  const sentinelChips = useMemo<SentinelChipItem[]>(() => {
    const chips: SentinelChipItem[] = [];
    for (const item of sentinel.overdueTasks.slice(0, 3)) chips.push(item);
    for (const item of sentinel.overdueFollowUps.slice(0, 3)) chips.push(item);
    for (const item of sentinel.nearDueNoTasks.slice(0, 3)) chips.push(item);
    for (const item of sentinel.staleProjects.slice(0, 3)) chips.push(item);
    return chips;
  }, [sentinel]);

  const sentinelCountsText = [
    sentinel.overdueTasks.length ? `逾期任务 ${sentinel.overdueTasks.length}` : '',
    sentinel.overdueFollowUps.length ? `跟进逾期 ${sentinel.overdueFollowUps.length}` : '',
    sentinel.nearDueNoTasks.length ? `临期无待办 ${sentinel.nearDueNoTasks.length}` : '',
    sentinel.staleProjects.length ? `停滞项目 ${sentinel.staleProjects.length}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const openProject = (projectId: string) => {
    setSelectedProjectId(projectId);
    setActiveView('projects');
  };

  const isSelectionDragClick = useSelectionDragGuard();

  const hasNonEmptySelection = () => {
    const sel = window.getSelection();
    return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
  };

  const handleSentinelClick = (item: SentinelChipItem) => {
    if (item.entity === 'task') {
      const t = taskMap.get(item.id);
      if (t) setEditingTask(t);
      return;
    }
    openProject(item.id);
  };

  /* ---- Projects overview ---- */
  const displayProjects = activeProjects;

  /* ---- Timeline current/next + free slots ---- */
  const nowMin = (() => {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  })();

  const currentEventId = useMemo(
    () => findCurrentTimelineEventId(todayTimeline, today, nowMin),
    [todayTimeline, today, nowMin]
  );

  const workSchedule = useMemo(
    () => normalizeWorkSchedulePrefs(settings.work_schedule),
    [settings.work_schedule]
  );

  const freeSlots = useMemo(
    () => computeFreeSlots(todayTimeline, today, workSchedule),
    [todayTimeline, today, workSchedule]
  );

  /* ---- Actions ---- */
  const handleSeedDemo = async () => {
    setSeeding(true);
    try {
      await apiFetch('/api/onboarding/seed-demo', { method: 'POST' });
      await refreshAll();
      showToast('已载入脱敏演示数据');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '载入失败', 'error');
    } finally {
      setSeeding(false);
    }
  };

  const handlePostponeAllOverdue = async () => {
    for (const t of dueTasks) {
      await runAction(
        'task.postpone',
        { id: t.id, dueDate: tomorrow },
        { baseVersion: t.version, silent: true }
      );
    }
    showToast(`已将 ${dueTasks.length} 项待办顺延至明日`);
    setGlobalModal(null);
  };

  const persistFocus = async (items: FocusEntry[], toastMessage?: string) => {
    const currentFocus =
      settings.focus && typeof settings.focus === 'object' && !Array.isArray(settings.focus)
        ? (settings.focus as Record<string, unknown>)
        : {};
    const nextFocus = {
      ...currentFocus,
      [today]: { items: items.map((it) => ({ taskId: it.taskId, locked: it.locked })) },
    };
    await runAction(
      'user.settings.update',
      { key: 'focus', value: nextFocus },
      { silent: true }
    );
    if (toastMessage) showToast(toastMessage);
  };

  const pinTask = async (t: TaskItem) => {
    if (focusEntries.length >= 3) {
      showToast('TOP3 已满，请先移除或解锁任务', 'error');
      return;
    }
    if (focusEntries.some((it) => it.taskId === t.id)) {
      showToast('该任务已在 TOP3 中', 'error');
      return;
    }
    try {
      await runAction(
        'task.set_top3',
        { id: t.id, date: today, pinned: true },
        { baseVersion: t.version, silent: true }
      );
      await persistFocus([...focusEntries, { taskId: t.id, locked: false }], '已置顶今日 TOP 3');
    } catch {
      /* toast shown by runAction */
    }
  };

  const unpinTask = async (t: TaskItem) => {
    const entry = focusEntries.find((it) => it.taskId === t.id);
    if (entry?.locked) {
      showToast('任务已锁定，请先解锁再移除', 'error');
      return;
    }
    try {
      await runAction(
        'task.set_top3',
        { id: t.id, date: today, pinned: false },
        { baseVersion: t.version, silent: true }
      );
      await persistFocus(
        focusEntries.filter((it) => it.taskId !== t.id),
        '已从 TOP3 移除'
      );
    } catch {
      /* toast shown by runAction */
    }
  };

  const toggleFocusLock = async (taskId: string) => {
    try {
      await persistFocus(
        focusEntries.map((it) => (it.taskId === taskId ? { ...it, locked: !it.locked } : it)),
        '已更新锁定状态'
      );
    } catch {
      /* toast shown by runAction */
    }
  };

  const moveFocus = async (taskId: string, dir: number) => {
    const idx = focusEntries.findIndex((it) => it.taskId === taskId);
    const targetIdx = idx + dir;
    if (idx === -1 || targetIdx < 0 || targetIdx >= focusEntries.length) return;
    const current = focusEntries[idx];
    const target = focusEntries[targetIdx];
    if (!current || !target) return;
    if (current.locked || target.locked) {
      showToast('已锁定的任务不能移动，请先解锁', 'error');
      return;
    }
    const next = focusEntries.map((it) => ({ ...it }));
    next[idx] = target;
    next[targetIdx] = current;
    try {
      await persistFocus(next);
    } catch {
      /* toast shown by runAction */
    }
  };

  const fillTop3 = async () => {
    const eligible = focusEligibleTasks(tasks, focusEntries, projectMap, today);
    const need = 3 - focusEntries.length;
    if (need <= 0) return;
    const added = eligible.slice(0, need);
    if (added.length === 0) {
      showToast('没有可补全的待办任务', 'error');
      return;
    }
    try {
      for (const t of added) {
        await runAction(
          'task.set_top3',
          { id: t.id, date: today, pinned: true },
          { baseVersion: t.version, silent: true }
        );
      }
      await persistFocus(
        [...focusEntries, ...added.map((t) => ({ taskId: t.id, locked: false }))],
        '已补全 TOP3 空位'
      );
    } catch {
      /* toast shown by runAction */
    }
  };

  const handleSmartTop3Fill = async () => {
    if (smartTop3Busy) return;
    setSmartTop3Busy(true);
    try {
      const res = await apiFetch<{
        ok: true;
        createdCount?: number;
        roundId?: string;
        existingPendingCount?: number;
        existingRoundId?: string | null;
        statusReason?: string;
        summaryZh?: string;
        suggestions?: Array<{ id?: string }>;
      }>('/api/ai/top3-fill', { method: 'POST', body: { date: today } });
      await refreshSlice('inbox');
      setAssistantOpen(true);
      setAssistantFocusRound({
        roundId:
          (res.createdCount ?? 0) > 0
            ? res.roundId ?? null
            : res.existingRoundId ?? res.roundId ?? null,
        via: 'top3_fill',
        ids: (res.suggestions ?? [])
          .map((s) => s.id)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
        notice: res.summaryZh,
        nonce: Date.now(),
      });
      showToast(res.summaryZh || '今日 TOP 3 补位建议已生成');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '智能补位失败', 'error');
    } finally {
      setSmartTop3Busy(false);
    }
  };

  const toggleDone = async (t: TaskItem) => {
    await runAction(
      'task.toggle_done',
      { id: t.id },
      { baseVersion: t.version, toastMessage: '已更新任务状态' }
    );
  };

  const askAi = (t: TaskItem) => {
    const proj = t.project_id ? projectMap.get(t.project_id) : null;
    setAssistantDraftPrefill(
      `请帮我推进任务「${t.title}」${proj ? `（项目：${proj.name}）` : ''}，给出下一步行动建议。`
    );
    setAssistantOpen(true);
  };

  const jumpTo = (target: 'due' | 'waiting' | 'projects' | 'timeline') => {
    if (target === 'projects') {
      setActiveView('projects');
      return;
    }
    const sectionId =
      target === 'due'
        ? 'today-sec-due'
        : target === 'waiting'
          ? 'today-sec-waiting'
          : 'today-sec-timeline';
    const el = document.getElementById(sectionId);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  /* ---- Row fragments ---- */
  const renderFocusRow = (entry: FocusEntry, idx: number) => {
    const task = taskMap.get(entry.taskId);
    if (!task) return null;
    const done = task.status === 'done' || task.status === 'cancelled';
    const dateMeta = done
      ? { text: '已完成', cls: 'is-done' }
      : formatUrgencyDateMeta(task, today);
    const pid = task.project_id || '';
    const proj = pid ? projectMap.get(pid) : null;
    const follow = taskFollowUp(task);
    const followBadge = formatFollowUpBadge(task, today, done);
    const showSecondaryFollow = Boolean(follow && follow !== taskUrgencyDate(task) && !done);
    const locked = entry.locked;
    const rankLocked = locked || idx === 0;
    return (
      <div
        key={task.id}
        data-entity-id={task.id}
        data-quote-boundary="true"
        className={`focus-item hover-host${locked ? ' locked' : ''}${done ? ' done' : ''}${
          highlightedId === task.id ? ' pulse-highlight' : ''
        }`}
      >
        <span className={`focus-rank${rankLocked ? ' is-locked is-first' : ''}`}>
          {String(idx + 1).padStart(2, '0')}
        </span>
        <input
          type="checkbox"
          className="task-check"
          checked={done}
          onChange={() => void toggleDone(task)}
          aria-label={`切换完成状态：${task.title || '未命名任务'}`}
        />
        <div className="focus-main">
          <span
            className="focus-title focus-edit"
            role="button"
            tabIndex={0}
            onClick={() => {
              if (isSelectionDragClick()) return;
              setEditingTask(task);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setEditingTask(task);
              }
            }}
          >
            <QuotableText
              entityType="task"
              entityId={task.id}
              projectId={task.project_id ?? null}
              field="title"
              version={task.version}
            >
              {task.title || '未命名任务'}
            </QuotableText>
          </span>
          <div className="focus-meta">
            {pid && proj ? (
              <span className="task-proj-ref">
                <i className={`proj-dot ${pdotClass(pid)}`} aria-hidden="true" />
                <QuotableText
                  entityType="project"
                  entityId={proj.id}
                  projectId={proj.id}
                  field="name"
                  version={proj.version}
                >
                  {proj.name}
                </QuotableText>
              </span>
            ) : (
              <span className="muted small">未关联项目</span>
            )}
            {task.module ? <span>· {task.module}</span> : null}
            {locked ? <span className="badge badge-muted">已锁定</span> : null}
            {followBadge ? (
              <span className={`v31-followup-badge${followBadge.overdue ? ' is-overdue' : ''}`}>
                {followBadge.text}
              </span>
            ) : null}
            {showSecondaryFollow ? <span>· 跟进 {shortDate(follow, today)}</span> : null}
          </div>
        </div>
        <div className="focus-right">
          <div className="focus-actions hover-actions">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => void toggleFocusLock(task.id)}
              title={locked ? '解锁' : '锁定'}
            >
              {locked ? '解锁' : '锁定'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={locked || idx === 0}
              onClick={() => void moveFocus(task.id, -1)}
              title="上移"
            >
              ↑
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={locked || idx >= focusEntries.length - 1}
              onClick={() => void moveFocus(task.id, 1)}
              title="下移"
            >
              ↓
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={locked}
              onClick={() => void unpinTask(task)}
              title="移除"
            >
              移除
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost task-ai-btn"
              onClick={() => askAi(task)}
              title="把这条重点交给右侧个人 Agent"
            >
              问 AI
            </button>
          </div>
          <div className="focus-right-meta">
            {dateMeta.cls === 'is-overdue' ? (
              <span className="badge badge-danger">已逾期</span>
            ) : null}
            <span className={`task-date-col ${dateMeta.cls}`}>{dateMeta.text}</span>
          </div>
        </div>
      </div>
    );
  };

  const renderTaskRow = (
    t: TaskItem,
    opts: { waitingDot?: boolean; showProject?: boolean; showFocusPin?: boolean } = {}
  ) => {
    const { waitingDot = false, showProject = true, showFocusPin = false } = opts;
    const done = t.status === 'done' || t.status === 'cancelled';
    const pid = t.project_id || '';
    const proj = pid ? projectMap.get(pid) : null;
    const dateMeta = done
      ? {
          text: t.completed_at ? shortDate(t.completed_at.slice(0, 10), today) : '已完成',
          cls: 'is-done',
        }
      : formatUrgencyDateMeta(t, today);
    const follow = taskFollowUp(t);
    const followBadge = formatFollowUpBadge(t, today, done);
    const showSecondaryFollow = Boolean(follow && follow !== taskUrgencyDate(t) && !done);
    const rowUrgencyClass =
      !done && dateMeta.cls === 'is-overdue'
        ? ' is-overdue'
        : !done && dateMeta.cls === 'is-today'
          ? ' is-today'
          : !done && t.status === 'waiting'
            ? ' is-waiting'
            : '';
    return (
      <div
        key={t.id}
        data-entity-id={t.id}
        data-task-id={t.id}
        data-quote-boundary="true"
        className={`task-row task-row-v2 hover-host${done ? ' is-done' : ''}${rowUrgencyClass}${
          highlightedId === t.id ? ' pulse-highlight' : ''
        }`}
        onPointerEnter={(e) => {
          if (e.pointerType === 'mouse') setHoveredTaskId(t.id);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setHoveredTaskId(null);
        }}
      >
        {waitingDot ? (
          <span
            className={`task-wait-dot${dateMeta.cls === 'is-overdue' ? ' is-danger' : ''}`}
            aria-hidden="true"
          />
        ) : (
          <input
            type="checkbox"
            className="task-check"
            checked={done}
            onChange={() => void toggleDone(t)}
            aria-label={`切换任务完成状态：${t.title || '未命名任务'}`}
          />
        )}
        <div className="task-main">
          <div className="task-title-line">
            <span
              className="task-title"
              onClick={() => {
                if (isSelectionDragClick()) return;
                setEditingTask(t);
              }}
            >
              <QuotableText
                entityType="task"
                entityId={t.id}
                projectId={t.project_id ?? null}
                field="title"
                version={t.version}
              >
                {t.title || '未命名任务'}
              </QuotableText>
            </span>
            {t.priority === '高' && !done ? <span className="task-flag task-flag-high">高</span> : null}
            {t.status === 'waiting' && !done ? (
              <span className="badge badge-waiting">
                等待{t.wait_contact || t.waiting_for ? ` · ${t.wait_contact || t.waiting_for}` : ''}
              </span>
            ) : null}
            {followBadge ? (
              <span className={`v31-followup-badge${followBadge.overdue ? ' is-overdue' : ''}`}>
                {followBadge.text}
              </span>
            ) : null}
          </div>
          <div className="task-sub-meta">
            {showProject ? (
              proj ? (
                <button
                  type="button"
                  className="task-proj-ref"
                  onClick={() => {
                    if (hasNonEmptySelection()) return;
                    openProject(proj.id);
                  }}
                >
                  <i className={`proj-dot ${pdotClass(proj.id)}`} aria-hidden="true" />
                  <QuotableText
                    entityType="project"
                    entityId={proj.id}
                    projectId={proj.id}
                    field="name"
                    version={proj.version}
                  >
                    {proj.name}
                  </QuotableText>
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
          {hoveredTaskId !== t.id ? (
            <div className="task-right-meta">
              {t.scheduled_date && !done ? (
                <span className="task-flag task-flag-sched">
                  {shortDate(t.scheduled_date, today)}
                  {t.scheduled_start ? ` ${t.scheduled_start}` : ''}
                </span>
              ) : null}
              <span className={`task-date-col ${dateMeta.cls}`}>{dateMeta.text}</span>
            </div>
          ) : null}
        </div>
        <div className="hover-actions">
            {waitingDot ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setFollowupTask(t)}
                >
                  催办话术
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setEditingTask(t)}
                >
                  跟进
                </button>
                {pid ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => openProject(pid)}
                  >
                    文档
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-sm btn-ghost task-ai-btn"
                  onClick={() => askAi(t)}
                  title="把这条任务交给右侧个人 Agent"
                >
                  问 AI
                </button>
              </>
            ) : (
              <>
                {showFocusPin && !done ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost task-pin-btn"
                    onClick={() => void pinTask(t)}
                    title="加入今日重点 TOP3"
                  >
                    置顶
                  </button>
                ) : null}
                {pid ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => openProject(pid)}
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
              </>
            )}
        </div>
      </div>
    );
  };

  const top3Placeholders = Math.max(0, 3 - focusEntries.length);
  const eligibleForPick = focusEligibleTasks(tasks, focusEntries, projectMap, today);

  return (
    <div>
      {/* M5 In-app EOD shutdown light reminder (reuses patrol.eod_ready SSE, never pushes external IM) */}
      {eodReadyNotice?.visible ? (
        <div className="v31-eod-banner" role="status">
          <span>{eodReadyNotice.message}</span>
          <div className="v31-eod-banner-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setGlobalModal('daily_shutdown')}
            >
              开始下班总结
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={dismissEodReadyNotice}
            >
              稍后
            </button>
          </div>
        </div>
      ) : null}

      {/* Empty workspace 3-choice onboarding card */}
      {isEmptyWorkspace ? (
        <div className="stats-row-wrap">
        <section className="card card-pad" aria-label="开局引导">
          <div className="card-head">
            <h2 className="card-title">欢迎来到个人工作台 · 选择你的起步方式</h2>
            <span className="pill pill-orange">首次进入</span>
          </div>
          <div className="onboarding-grid">
            <div className="onboarding-card">
              <div>
                <strong>1. 从零开始</strong>
              </div>
              <button type="button" className="btn btn-signal" onClick={() => setGlobalModal('new_project')}>
                新建首个项目
              </button>
            </div>
            <div className="onboarding-card">
              <div>
                <strong>2. 导入历史数据</strong>
              </div>
              <button type="button" className="btn" onClick={() => setActiveView('settings')}>
                前往备份与迁移
              </button>
            </div>
            <div className="onboarding-card">
              <div>
                <strong>3. 载入脱敏演示数据</strong>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={seeding}
                onClick={() => void handleSeedDemo()}
              >
                {seeding ? '正在载入…' : '载入演示数据'}
              </button>
            </div>
          </div>
        </section>
        </div>
      ) : null}

      {/* 4 KPI stat cards */}
      <div className="stats-row-wrap">
        <div className="kpi-grid-4">
          <button
            type="button"
            className="kpi-card stat-card stat-card-btn"
            onClick={() => jumpTo('due')}
          >
            <div className="kpi-value is-red">{dueTasks.length}</div>
            <div className="kpi-label">到期及逾期</div>
          </button>
          <button
            type="button"
            className="kpi-card stat-card stat-card-btn"
            onClick={() => jumpTo('waiting')}
          >
            <div className="kpi-value is-amber">{waitingTasks.length}</div>
            <div className="kpi-label">等待跟进</div>
          </button>
          <button
            type="button"
            className="kpi-card stat-card stat-card-btn"
            onClick={() => jumpTo('projects')}
          >
            <div className="kpi-value is-ink">{activeProjects.length}</div>
            <div className="kpi-label">在手项目</div>
          </button>
          <button
            type="button"
            className="kpi-card stat-card stat-card-btn"
            onClick={() => jumpTo('timeline')}
          >
            <div className="kpi-value is-blue">{todayTimeline.length}</div>
            <div className="kpi-label">今日日程</div>
          </button>
        </div>
      </div>

      {/* Risk sentinel */}
      {sentinel.total > 0 ? (
        <section className="sentinel-bar" aria-label="需要留意">
          <div className="sentinel-head">
            <div className="sentinel-title-wrap">
              <span className="sentinel-dot" aria-hidden="true" />
              <strong>需要留意</strong>
              <span className="muted small">{sentinelCountsText}</span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-ghost task-due-right"
              onClick={() => setActiveView('settings')}
              title={`当前提醒规则：停滞超 ${staleDays} 天、临期 ${nearDueDays} 天内无待办`}
            >
              调整提醒
            </button>
          </div>
          <div className="sentinel-chips">
            {sentinelChips.map((item) => {
              const cls =
                item.kind === 'overdue'
                  ? 'sentinel-danger'
                  : item.kind === 'stale'
                    ? 'sentinel-muted'
                    : 'sentinel-warn';
              const label =
                item.kind === 'overdue'
                  ? '逾期任务'
                  : item.kind === 'followup'
                    ? '跟进逾期'
                    : item.kind === 'near'
                      ? '临期无待办'
                      : `停滞 >${sentinel.staleDays}天`;
              return (
                <button
                  key={`${item.kind}-${item.entity}-${item.id}`}
                  type="button"
                  className={`sentinel-chip ${cls}`}
                  onClick={() => handleSentinelClick(item)}
                >
                  <span className="sentinel-tag">{label}</span>
                  <span className="sentinel-name">{item.title}</span>
                  <span className="sentinel-meta">{item.meta}</span>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Main 2-column layout: Wide left (Tasks) + Narrow right (Timeline + Projects) */}
      <div className="today-layout">
        <div className="section-stack">
          {/* TOP 3 */}
          <section id="today-sec-focus" className={`card card-pad today-card${focusSectionHighlight ? ' pulse-highlight' : ''}`}>
            <div className="card-head">
              <div className="card-head-left">
                <h2>今日重点 TOP 3</h2>
                <span className="mono-count tabular-nums">{focusEntries.length}/3</span>
              </div>
              <div className="today-focus-head-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-ai-assist"
                  data-top3-fill-btn="true"
                  disabled={smartTop3Busy}
                  onClick={() => void handleSmartTop3Fill()}
                >
                  {smartTop3Busy ? '补位中…' : '智能补位'}
                </button>
                {focusEntries.length < 3 ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => void fillTop3()}
                  >
                    按临期填满
                  </button>
                ) : (
                  <span className="muted small mono">FOCUS</span>
                )}
              </div>
            </div>
            <div className="focus-list">
              {focusEntries.map((entry, idx) => renderFocusRow(entry, idx))}
              {Array.from({ length: top3Placeholders }).map((_, i) => {
                const rank = focusEntries.length + i + 1;
                return (
                  <div key={`focus-empty-${rank}`} className="focus-empty">
                    <span className="focus-rank is-empty">{String(rank).padStart(2, '0')}</span>
                    <span>待选今日重点</span>
                  </div>
                );
              })}
            </div>
            {focusEntries.length < 3 && eligibleForPick.length > 0 ? (
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const t = eligibleForPick.find((x) => x.id === pickValue) ?? eligibleForPick[0];
                  if (!t) return;
                  setPickValue('');
                  void pinTask(t);
                }}
              >
                <select
                  className="select"
                  name="taskId"
                  aria-label="选择重点任务"
                  value={pickValue}
                  onChange={(e) => setPickValue(e.target.value)}
                >
                  <option value="">选择任务置顶…</option>
                  {eligibleForPick.map((t) => {
                    const due = taskDue(t);
                    const proj = t.project_id ? projectMap.get(t.project_id) : null;
                    return (
                      <option key={t.id} value={t.id}>
                        {`${t.title || '未命名任务'} · ${proj ? proj.name : '未关联项目'}${
                          due ? ` · ${shortDate(due, today)}` : ''
                        }`}
                      </option>
                    );
                  })}
                </select>
                <button type="submit" className="btn btn-sm">
                  加入 TOP3
                </button>
              </form>
            ) : focusEntries.length < 3 ? (
              <div className="section-empty">暂无可用待办任务</div>
            ) : null}
          </section>

          {/* Due & overdue */}
          <section id="today-sec-due" className="card card-pad today-card">
            <div className="card-head">
              <div className="card-head-left">
                <h2>
                  {remainingDue.length === dueTasks.length ? '到期与逾期任务' : '其他到期与逾期任务'}
                </h2>
                <span className="mono-count tabular-nums">{remainingDue.length}</span>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setActiveView('tasks')}
              >
                全部任务
              </button>
            </div>
            {remainingDue.length === 0 ? (
              <div className="section-empty">今天没有到期任务</div>
            ) : (
              <div className="task-list">
                {remainingDue.map((t) =>
                  renderTaskRow(t, { showProject: true, showFocusPin: canPinFocus })
                )}
              </div>
            )}
          </section>

          {/* Waiting & follow-up */}
          <section id="today-sec-waiting" className="card card-pad today-card">
            <div className="card-head">
              <div className="card-head-left">
                <h2>等待与跟进</h2>
                <span className="mono-count tabular-nums">{waitingTasks.length}</span>
              </div>
              <span className="muted small">按时间紧迫度排序</span>
            </div>
            {waitingTasks.length === 0 ? (
              <div className="section-empty">没有等待跟进的任务</div>
            ) : (
              <div className="task-list">
                {waitingTasks.map((t) =>
                  renderTaskRow(t, { showProject: true, waitingDot: true, showFocusPin: false })
                )}
              </div>
            )}
          </section>

          {/* Unscheduled */}
          {unscheduledTasks.length > 0 ? (
            <section className="card card-pad today-card">
              <div className="card-head">
                <div className="card-head-left">
                  <h2>未安排任务</h2>
                  <span className="mono-count tabular-nums">{unscheduledTasks.length}</span>
                </div>
              </div>
              <div className="task-list">
                {unscheduledTasks.map((t) =>
                  renderTaskRow(t, { showProject: true, showFocusPin: canPinFocus })
                )}
              </div>
            </section>
          ) : null}
        </div>

        <div className="section-stack">
          {/* Today schedule */}
          <section id="today-sec-timeline" className="card card-pad today-card">
            <div className="card-head">
              <div className="card-head-left">
                <h2>今日日程</h2>
                <span className="mono-count tabular-nums">{todayTimeline.length}</span>
              </div>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setEventOpen(true)}>
                + 记日程
              </button>
            </div>
            <div className="timeline">
              {todayTimeline.length === 0 ? (
                <div className="section-empty">今天没有日程</div>
              ) : (
                todayTimeline.map((item) => {
                  const proj = item.projectId ? projectMap.get(item.projectId) ?? null : null;
                  const projName = proj?.name ?? '';
                  const isCurrent = currentEventId === item.id;
                  const isPast = isTimelineEventPast(item, today, nowMin, isCurrent);
                  const entityType = item.kind === 'task_block' ? 'task' : 'event';
                  const entityId = item.masterId || item.id;
                  const rangeText = item.allDay
                    ? '全天'
                    : `${item.startTime}${item.endTime ? `–${item.endTime}` : ''}`;
                  return (
                    <div
                      key={item.id}
                      data-quote-boundary="true"
                      className={`timeline-item${isCurrent ? ' is-current' : isPast ? ' is-past' : ''}`}
                    >
                      <div className="timeline-time">
                        {item.allDay ? '全天' : item.startTime || '全天'}
                      </div>
                      <div className="timeline-axis" aria-hidden="true">
                        <span className="timeline-dot" />
                      </div>
                      <div className="timeline-body">
                        <div className="timeline-title">
                          <QuotableText
                            entityType={entityType}
                            entityId={entityId}
                            projectId={item.projectId ?? null}
                            field="title"
                            version={item.version}
                          >
                            {item.title || '未命名日程'}
                          </QuotableText>
                        </div>
                        <div className="timeline-meta">
                          <span>{rangeText}</span>
                          {proj ? (
                            <>
                              <span> · </span>
                              <QuotableText
                                entityType="project"
                                entityId={proj.id}
                                projectId={proj.id}
                                field="name"
                                version={proj.version}
                              >
                                {projName}
                              </QuotableText>
                            </>
                          ) : null}
                          {item.kind === 'task_block' ? (
                            <span> · 任务时间块</span>
                          ) : item.readOnly ? (
                            <span> · Outlook 只读</span>
                          ) : item.location ? (
                            <>
                              <span> · </span>
                              <QuotableText
                                entityType="event"
                                entityId={entityId}
                                projectId={item.projectId ?? null}
                                field="location"
                                version={item.version}
                              >
                                {item.location}
                              </QuotableText>
                            </>
                          ) : item.note ? (
                            <>
                              <span> · </span>
                              <QuotableText
                                entityType="event"
                                entityId={entityId}
                                projectId={item.projectId ?? null}
                                field="note"
                                version={item.version}
                              >
                                {item.note}
                              </QuotableText>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <div className="free-slots">
              <span className="muted">空闲时段</span>
              <span>{freeSlots.length > 0 ? freeSlots.join('、') : '无完整空档'}</span>
            </div>
          </section>

          {/* Active projects overview */}
          <section className="card card-pad today-card">
            <div className="card-head">
              <div className="card-head-left">
                <h2>在手项目概况</h2>
                <span className="mono-count tabular-nums">{activeProjects.length}</span>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setActiveView('projects')}
              >
                全部
              </button>
            </div>
            {activeProjects.length === 0 ? (
              <div className="section-empty">还没有项目</div>
            ) : (
              <div className="project-brief-list">
                {displayProjects.slice(0, 8).map((p) => {
                  const group = smartGroupOf(p, today, staleDays);
                  const updated = (p.updated_at || p.created_at || '').slice(0, 10);
                  const stale = updated ? diffDays(today, updated) : 0;
                  const isStale = stale > staleDays;
                  const bidDue = projectBidDue(p);
                  const deadline = bidDue || p.due_date || '';
                  const isPrivate = p.ai_scope_policy === 'isolated';
                  const subLine = (p.next_step || p.progress_summary || '').trim();
                  return (
                    <div
                      key={p.id}
                      role="button"
                      tabIndex={0}
                      className="project-brief"
                      onClick={() => openProject(p.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openProject(p.id);
                        }
                      }}
                    >
                      <div className="project-brief-main">
                        <div className="project-brief-top">
                          <span className="project-brief-name task-title">{p.name || '未命名项目'}</span>
                          <span className="project-brief-stage">{p.stage || '待确认'}</span>
                        </div>
                        {subLine ? <div className="project-brief-sub">{subLine}</div> : null}
                        <div className="project-brief-foot">
                          <span className="mono-tag">{p.type || '项目'}</span>
                          {p.risk === '高' || p.risk === '紧急' ? (
                            <span className="task-flag task-flag-danger">高风险</span>
                          ) : null}
                          {isPrivate ? (
                            <span className="task-flag task-flag-lock">隐私隔离</span>
                          ) : null}
                          <span className="spacer" />
                          {isStale ? (
                            <span className="task-flag task-flag-warn">停滞 {stale} 天</span>
                          ) : group === 'waiting' ? (
                            <span className="task-flag task-flag-wait">等待中</span>
                          ) : null}
                          {deadline ? (
                            <span className="mono-due">止 {shortDate(deadline, today)}</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* End-of-Day Summary Modal (single/batch postpone & to-waiting with horizontal inline form) */}
      {eodOpen ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="下班总结">
          <div className="modal-card modal-card-wide">
            <div className="modal-head">
              <h3 className="modal-title">下班总结 · 处理今日未完成项</h3>
              <button type="button" className="icon-btn" onClick={() => setGlobalModal(null)} aria-label="关闭">
                ✕
              </button>
            </div>

            {dueTasks.length === 0 ? (
              <div className="empty-state">今天没有到期任务</div>
            ) : (
              <div className="section-stack">
                <div className="toolbar">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handlePostponeAllOverdue()}
                  >
                    全部顺延明日 ({tomorrow})
                  </button>
                </div>
                {dueTasks.map((t) => {
                  const draft = waitingDrafts[t.id] ?? { who: t.waiting_for || '', date: tomorrow };
                  return (
                    <div key={t.id} className="card card-pad">
                      <div className="task-title">{t.title}</div>
                      <div className="inline-row-form">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            void runAction(
                              'task.postpone',
                              { id: t.id, dueDate: tomorrow },
                              { baseVersion: t.version, toastMessage: '已顺延明日' }
                            )
                          }
                        >
                          顺延明日
                        </button>
                        <input
                          className="input input-sm grow"
                          value={draft.who}
                          onChange={(e) =>
                            setWaitingDrafts((prev) => ({
                              ...prev,
                              [t.id]: { ...draft, who: e.target.value },
                            }))
                          }
                          placeholder="等待对象（如：客户王工）"
                          aria-label={`等待对象 ${t.title}`}
                        />
                        <input
                          className="input input-sm settings-control-w tabular-nums"
                          type="date"
                          value={draft.date}
                          onChange={(e) =>
                            setWaitingDrafts((prev) => ({
                              ...prev,
                              [t.id]: { ...draft, date: e.target.value },
                            }))
                          }
                          aria-label={`跟进日期 ${t.title}`}
                        />
                        <button
                          type="button"
                          className="btn btn-sm btn-signal"
                          onClick={() => {
                            if (!draft.who.trim()) {
                              showToast('请先填写等待对象', 'error');
                              return;
                            }
                            void runAction(
                              'task.to_waiting',
                              {
                                id: t.id,
                                waitingFor: draft.who.trim(),
                                followUpDate: draft.date,
                              },
                              { baseVersion: t.version, toastMessage: '已转为等待' }
                            );
                          }}
                        >
                          转等待
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => setGlobalModal(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {globalModal === 'new_task' ? (
        <NewTaskModal projects={projects} onClose={() => setGlobalModal(null)} />
      ) : null}

      {globalModal === 'new_project' ? <NewProjectModal onClose={() => setGlobalModal(null)} /> : null}

      {eventOpen ? (
        <AddEventModal projects={projects} today={today} onClose={() => setEventOpen(false)} />
      ) : null}

      {followupTask ? (
        <FollowupDraftModal task={followupTask} onClose={() => setFollowupTask(null)} />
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
