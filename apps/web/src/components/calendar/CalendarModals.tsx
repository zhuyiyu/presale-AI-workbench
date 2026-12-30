import React from 'react';
import type { ParsedNaturalSchedule } from '@workbench/shared';
import { minutesToTime, timeToMinutes } from '../../lib/calendar-grid';
import type { CalendarItem, ProjectItem, TaskItem } from '../../lib/types';
import { VoiceTextarea } from '../VoiceInput';

/* -------------------------------------------------------------------------- */
/* Shared calendar types & formatting helpers (imported by CalendarView et al) */
/* -------------------------------------------------------------------------- */

export type CalendarViewMode = 'month' | 'week' | 'day';

export interface CalendarDragPayload {
  kind: 'event' | 'task_block' | 'pool_task';
  id: string;
  version: number;
  durationMinutes: number;
  origDate?: string;
  origEndDate?: string;
  origStart?: string;
  origEnd?: string;
  /** Day cell where the drag actually started (week all-day row has one pill per day). */
  grabDate?: string;
  allDaySource?: boolean;
  isRecurring?: boolean;
}

export interface CalendarDropPreview {
  date: string;
  startSlot: number;
  spanSlots: number;
}

/** 日历条目划词点击守卫：区分真实拖选与纯单击，拖选松手后的合成 click 不打开编辑/排期弹窗。 */
export function useCalendarQuoteSelectionGuard(): () => boolean {
  const dragRef = React.useRef(false);
  const downRef = React.useRef<{ x: number; y: number } | null>(null);
  React.useEffect(() => {
    const onDown = (e: MouseEvent) => { downRef.current = { x: e.clientX, y: e.clientY }; dragRef.current = false; };
    const onMove = (e: MouseEvent) => { if (downRef.current && Math.hypot(e.clientX - downRef.current.x, e.clientY - downRef.current.y) > 4) dragRef.current = true; };
    const onUp = () => { downRef.current = null; };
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
    return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0) || dragRef.current;
  };
}

/** 标题正文按下时临时关闭外层 HTML5 draggable（draggable 容器 UA 样式禁选文本且抢占拖选），松手恢复，非正文区仍走原拖拽排期。 */
export function handleQuoteDraggableMouseDown(e: React.MouseEvent<HTMLElement>, canDrag: boolean): void {
  const el = e.currentTarget;
  const fromQuote = Boolean((e.target as HTMLElement | null)?.closest?.('[data-quote-body]'));
  el.draggable = canDrag && !fromQuote;
  if (el.draggable || typeof window === 'undefined') return;
  const restore = () => {
    el.draggable = canDrag;
    window.removeEventListener('mouseup', restore, true);
    window.removeEventListener('dragend', restore, true);
  };
  window.addEventListener('mouseup', restore, true);
  window.addEventListener('dragend', restore, true);
}

export interface TaskBlockDraft {
  done: boolean;
  allDay: boolean;
  scheduledDate: string;
  scheduledStart: string;
  scheduledEnd: string;
  title: string;
  priority: string;
  projectId: string;
  dueDate: string;
  followUpDate: string;
  waitingFor: string;
  note: string;
  status: string;
}

export interface CreateEventDraft {
  title: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
  category: string;
  projectId: string;
  rrule: string;
}

export interface EditEventDraft {
  title: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
  category: string;
  projectId: string;
  location: string;
  meetingUrl: string;
  rrule: string;
  note: string;
}

export interface ScheduleTaskModalState {
  task: TaskItem;
  date: string;
  start: string;
  end: string;
  allDay: boolean;
}

export interface TaskBlockModalState {
  item: CalendarItem;
  task: TaskItem | null;
}

export interface OverflowModalState {
  date: string;
  title: string;
  items: CalendarItem[];
}

export const WEEKDAY_HEADERS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const RRULE_DAY_ZH: Record<string, string> = {
  MO: '一',
  TU: '二',
  WE: '三',
  TH: '四',
  FR: '五',
  SA: '六',
  SU: '日',
};

export function hasRecognizedSchedule(parsed: ParsedNaturalSchedule): boolean {
  return parsed.matchedText.trim().length > 0 || parsed.rrule !== '' || !parsed.allDay;
}

export function formatParsedHint(parsed: ParsedNaturalSchedule): string {
  const dateLabel = (ymd: string) => `${Number(ymd.slice(5, 7))}月${Number(ymd.slice(8, 10))}日`;
  const datePart =
    parsed.startDate === parsed.endDate
      ? dateLabel(parsed.startDate)
      : `${dateLabel(parsed.startDate)}–${dateLabel(parsed.endDate)}`;
  const timePart = parsed.allDay
    ? '全天'
    : `${parsed.startTime}${parsed.endTime ? `–${parsed.endTime}` : ''}`;
  return `${datePart} ${timePart}`;
}

export function formatRRuleSummary(rrule: string): string {
  if (!rrule) return '';
  if (rrule === 'FREQ=DAILY') return '每天';
  if (rrule === 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR') return '每个工作日';
  if (rrule === 'FREQ=WEEKLY') return '每周';
  if (rrule === 'FREQ=MONTHLY') return '每月';
  const monthly = /^FREQ=MONTHLY;BYMONTHDAY=(\d+)$/.exec(rrule);
  if (monthly && monthly[1]) return `每月${monthly[1]}日`;
  const weekly = /^FREQ=WEEKLY;BYDAY=([A-Z,]+)$/.exec(rrule);
  if (weekly && weekly[1]) {
    const days = weekly[1]
      .split(',')
      .map((d) => RRULE_DAY_ZH[d] ?? d)
      .join('、');
    return `每周${days}`;
  }
  return rrule;
}

export function itemSourceLabel(item: CalendarItem): string {
  if (item.readOnly) return '外部同步 · 只读';
  if (item.kind === 'task_block') return '已排期任务';
  return '个人日程';
}

export const EVENT_CATEGORY_ZH: Record<string, string> = {
  work: '工作',
  meeting: '会议',
  deadline: '截止里程碑',
  personal: '个人',
  other: '其他',
};

export function slotToTime(slot: number): string {
  const clamped = Math.max(0, Math.min(96, slot));
  if (clamped >= 96) return '23:59';
  return minutesToTime(clamped * 15);
}

export function addMinutesToTime(hhmm: string, minutes: number): string {
  const base = timeToMinutes(hhmm);
  if (base === null) return hhmm;
  const total = Math.max(0, Math.min(23 * 60 + 59, base + minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function calcTimeDiffMinutes(start: string, end: string): number | null {
  const s = timeToMinutes(start);
  const e = timeToMinutes(end);
  if (s === null || e === null) return null;
  return e - s;
}

export function formatDurationLabel(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes));
  if (safe === 0) return '';
  if (safe % 60 === 0) return `${safe / 60}小时`;
  if (safe > 60) {
    const hours = Math.round((safe / 60) * 10) / 10;
    return `${hours}小时`;
  }
  return `${safe}分钟`;
}

export function resolveSlotConflictTitle(
  items: readonly CalendarItem[],
  excludeMasterId: string,
  date: string,
  startSlot: number,
  endSlot: number
): string {
  const startMin = startSlot * 15;
  const endMin = endSlot * 15;
  for (const other of items) {
    if (other.masterId === excludeMasterId) continue;
    if (other.startDate !== date) continue;
    if (other.allDay || !other.startTime) continue;
    const oStart = timeToMinutes(other.startTime) ?? 0;
    const oEndRaw = other.endTime ? timeToMinutes(other.endTime) : null;
    const oEnd = oEndRaw !== null && oEndRaw > oStart ? oEndRaw : Math.min(1440, oStart + 60);
    if (startMin < oEnd && endMin > oStart) return other.title;
  }
  return '';
}

export function resolveTimeConflictTitle(
  items: readonly CalendarItem[],
  excludeMasterId: string,
  date: string,
  startTime: string,
  endTime: string
): string {
  const startMin = timeToMinutes(startTime);
  if (startMin === null) return '';
  const rawEnd = endTime ? timeToMinutes(endTime) : null;
  const endMin =
    endTime === '23:59' ? 1440 : rawEnd !== null && rawEnd > startMin ? rawEnd : startMin + 60;
  for (const other of items) {
    if (other.masterId === excludeMasterId) continue;
    if (other.startDate !== date) continue;
    if (other.allDay || !other.startTime) continue;
    const oStart = timeToMinutes(other.startTime) ?? 0;
    const oEndRaw = other.endTime ? timeToMinutes(other.endTime) : null;
    const oEnd = oEndRaw !== null && oEndRaw > oStart ? oEndRaw : Math.min(1440, oStart + 60);
    if (startMin < oEnd && endMin > oStart) return other.title;
  }
  return '';
}

export function LockIcon() {
  return (
    <svg
      className="cal-lock-icon"
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      aria-label="只读"
      role="img"
      focusable="false"
    >
      <rect x="2.5" y="5.2" width="7" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M4 5.2V4a2 2 0 0 1 4 0v1.2"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/* -------------------------------------------------------------------------- */
/* Calendar Modals (New Event / Schedule Task / Task Block / Overflow / Detail) */
/* -------------------------------------------------------------------------- */

export interface CalendarModalsProps {
  createDraft: CreateEventDraft | null;
  setCreateDraft: React.Dispatch<React.SetStateAction<CreateEventDraft | null>>;
  createParsed: ParsedNaturalSchedule | null;
  createConflicts: CalendarItem[];
  markManualTimeOverride: () => void;
  handleCreateEvent: () => Promise<void> | void;
  handleAskAssistantToParse: () => void;

  scheduleTaskModal: ScheduleTaskModalState | null;
  setScheduleTaskModal: React.Dispatch<React.SetStateAction<ScheduleTaskModalState | null>>;
  handleConfirmScheduleTask: () => Promise<void> | void;

  taskBlockModal: TaskBlockModalState | null;
  taskBlockDraft: TaskBlockDraft | null;
  setTaskBlockDraft: React.Dispatch<React.SetStateAction<TaskBlockDraft | null>>;
  taskBlockDurationMinutes: number | null;
  taskBlockConflictTitle: string | null;
  projects: ProjectItem[];
  closeTaskBlockModal: () => void;
  handleSaveTaskBlock: (e: React.FormEvent) => Promise<void> | void;
  handleUnscheduleTaskBlock: () => Promise<void> | void;
  handleAskAssistantRescheduleTaskBlock: () => void;

  overflowModal: OverflowModalState | null;
  setOverflowModal: React.Dispatch<React.SetStateAction<OverflowModalState | null>>;
  rangeItems: CalendarItem[];
  taskById: Map<string, TaskItem>;
  toggleTaskBlockDone: (e: React.MouseEvent, item: CalendarItem) => Promise<void> | void;
  openTaskBlockModal: (item: CalendarItem) => void;
  openItem: (item: CalendarItem) => void;
  handleUnscheduleOverflowTaskBlock: (item: CalendarItem) => Promise<void> | void;

  editingItem: CalendarItem | null;
  eventEditMode: boolean;
  editEventDraft: EditEventDraft | null;
  setEventEditMode: React.Dispatch<React.SetStateAction<boolean>>;
  setEditEventDraft: React.Dispatch<React.SetStateAction<EditEventDraft | null>>;
  closeDetailModal: () => void;
  startEditEvent: (item: CalendarItem) => void;
  saveEditedEvent: (e: React.FormEvent) => Promise<void> | void;
  handleDeleteEvent: (item: CalendarItem) => Promise<void> | void;
  handleUnscheduleTaskFromDetail: (item: CalendarItem) => Promise<void> | void;
}

export function CalendarModals({
  createDraft,
  setCreateDraft,
  createParsed,
  createConflicts,
  markManualTimeOverride,
  handleCreateEvent,
  handleAskAssistantToParse,
  scheduleTaskModal,
  setScheduleTaskModal,
  handleConfirmScheduleTask,
  taskBlockModal,
  taskBlockDraft,
  setTaskBlockDraft,
  taskBlockDurationMinutes,
  taskBlockConflictTitle,
  projects,
  closeTaskBlockModal,
  handleSaveTaskBlock,
  handleUnscheduleTaskBlock,
  handleAskAssistantRescheduleTaskBlock,
  overflowModal,
  setOverflowModal,
  rangeItems,
  taskById,
  toggleTaskBlockDone,
  openTaskBlockModal,
  openItem,
  handleUnscheduleOverflowTaskBlock,
  editingItem,
  eventEditMode,
  editEventDraft,
  setEventEditMode,
  setEditEventDraft,
  closeDetailModal,
  startEditEvent,
  saveEditedEvent,
  handleDeleteEvent,
  handleUnscheduleTaskFromDetail,
}: CalendarModalsProps) {
  return (
    <>
      {/* Create Event Modal (embedded silent NL detection) */}
      {createDraft ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新建日程">
          <div className="modal-card">
            <div className="modal-head">
              <h3 className="modal-title">新建日程</h3>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭新建日程"
                onClick={() => setCreateDraft(null)}
              >
                ✕
              </button>
            </div>
            <form
              className="form-grid"
              onSubmit={async (e) => {
                e.preventDefault();
                await handleCreateEvent();
              }}
            >
              <div>
                <label className="field-label" htmlFor="cal-new-title">
                  日程标题
                </label>
                <input
                  id="cal-new-title"
                  className="input"
                  value={createDraft.title}
                  onChange={(e) => setCreateDraft({ ...createDraft, title: e.target.value })}
                  placeholder="例如：明天下午2点到4点方案评审"
                  aria-label="日程标题"
                  required
                  autoFocus
                />
                {createParsed && hasRecognizedSchedule(createParsed) ? (
                  <div className="cal-modal-nl-hint" role="status">
                    <span className="cal-modal-nl-spark" aria-hidden="true">
                      ✦
                    </span>
                    <span>
                      已识别：{formatParsedHint(createParsed)}
                      {createParsed.rrule
                        ? ` · 重复：${formatRRuleSummary(createParsed.rrule)}`
                        : ''}
                    </span>
                  </div>
                ) : null}
                {createConflicts.length > 0 && !createDraft.allDay ? (
                  <div className="cal-modal-nl-conflict" role="status">
                    与「{createConflicts.map((c) => c.title).join('、')}」时间重叠
                  </div>
                ) : null}
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="cal-new-sd">
                    开始日期
                  </label>
                  <input
                    id="cal-new-sd"
                    className="input tabular-nums"
                    type="date"
                    value={createDraft.startDate}
                    onChange={(e) => {
                      markManualTimeOverride();
                      const nextStart = e.target.value;
                      setCreateDraft({
                        ...createDraft,
                        startDate: nextStart,
                        endDate:
                          createDraft.endDate < nextStart ? nextStart : createDraft.endDate,
                      });
                    }}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="cal-new-ed">
                    结束日期
                  </label>
                  <input
                    id="cal-new-ed"
                    className="input tabular-nums"
                    type="date"
                    value={createDraft.endDate}
                    onChange={(e) => {
                      markManualTimeOverride();
                      setCreateDraft({ ...createDraft, endDate: e.target.value });
                    }}
                  />
                </div>
              </div>
              <div className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-row-title">全天日程</div>
                </div>
                <input
                  type="checkbox"
                  checked={createDraft.allDay}
                  aria-label="全天日程"
                  onChange={(e) => {
                    markManualTimeOverride();
                    setCreateDraft({ ...createDraft, allDay: e.target.checked });
                  }}
                />
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="cal-new-st">
                    开始时间
                  </label>
                  <input
                    id="cal-new-st"
                    className="input tabular-nums"
                    type="time"
                    disabled={createDraft.allDay}
                    value={createDraft.startTime}
                    onChange={(e) => {
                      markManualTimeOverride();
                      setCreateDraft({ ...createDraft, startTime: e.target.value });
                    }}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="cal-new-et">
                    结束时间
                  </label>
                  <input
                    id="cal-new-et"
                    className="input tabular-nums"
                    type="time"
                    disabled={createDraft.allDay}
                    value={createDraft.endTime}
                    onChange={(e) => {
                      markManualTimeOverride();
                      setCreateDraft({ ...createDraft, endTime: e.target.value });
                    }}
                  />
                </div>
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="cal-new-cat">
                    分类
                  </label>
                  <select
                    id="cal-new-cat"
                    className="select"
                    value={createDraft.category}
                    onChange={(e) => setCreateDraft({ ...createDraft, category: e.target.value })}
                  >
                    <option value="work">工作</option>
                    <option value="meeting">会议</option>
                    <option value="deadline">截止里程碑</option>
                    <option value="personal">个人</option>
                    <option value="other">其他</option>
                  </select>
                </div>
                <div>
                  <label className="field-label" htmlFor="cal-new-rrule">
                    重复规则
                  </label>
                  <select
                    id="cal-new-rrule"
                    className="select"
                    value={createDraft.rrule}
                    onChange={(e) => {
                      markManualTimeOverride();
                      setCreateDraft({ ...createDraft, rrule: e.target.value });
                    }}
                  >
                    <option value="">不重复</option>
                    <option value="FREQ=DAILY">每天</option>
                    <option value="FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR">每个工作日</option>
                    <option value="FREQ=WEEKLY">每周</option>
                    <option value="FREQ=MONTHLY">每月</option>
                    {createDraft.rrule &&
                    ![
                      'FREQ=DAILY',
                      'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
                      'FREQ=WEEKLY',
                      'FREQ=MONTHLY',
                    ].includes(createDraft.rrule) ? (
                      <option value={createDraft.rrule}>
                        {formatRRuleSummary(createDraft.rrule)}（自定义）
                      </option>
                    ) : null}
                  </select>
                </div>
              </div>
              <div className="modal-foot modal-foot-split cal-create-foot">
                <button
                  type="button"
                  className="cal-modal-ai-link"
                  onClick={handleAskAssistantToParse}
                >
                  粘贴长段会议通知？交给右侧助手拆解 →
                </button>
                <div className="cal-modal-actions">
                  <button type="button" className="btn" onClick={() => setCreateDraft(null)}>
                    取消
                  </button>
                  <button type="submit" className="btn btn-primary">
                    创建
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Touch-friendly Schedule Task Modal */}
      {scheduleTaskModal ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="排入日程时段">
          <div className="modal-card">
            <div className="modal-head">
              <h3 className="modal-title">排入时间块 · {scheduleTaskModal.task.title}</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setScheduleTaskModal(null)}
              >
                ✕
              </button>
            </div>
            <form
              className="form-grid"
              onSubmit={async (e) => {
                e.preventDefault();
                await handleConfirmScheduleTask();
              }}
            >
              <div>
                <label className="field-label" htmlFor="sched-date">
                  日期
                </label>
                <input
                  id="sched-date"
                  className="input tabular-nums"
                  type="date"
                  value={scheduleTaskModal.date}
                  onChange={(e) =>
                    setScheduleTaskModal({ ...scheduleTaskModal, date: e.target.value })
                  }
                />
              </div>
              <div className="settings-row">
                <div className="settings-row-info">
                  <div className="settings-row-title">全天任务</div>
                </div>
                <input
                  type="checkbox"
                  checked={scheduleTaskModal.allDay}
                  aria-label="全天任务"
                  onChange={(e) => {
                    const checked = e.target.checked;
                    const nextStart = scheduleTaskModal.start || '09:00';
                    setScheduleTaskModal({
                      ...scheduleTaskModal,
                      allDay: checked,
                      ...(checked
                        ? {}
                        : {
                            start: nextStart,
                            end:
                              scheduleTaskModal.end &&
                              (calcTimeDiffMinutes(nextStart, scheduleTaskModal.end) ?? 0) > 0
                                ? scheduleTaskModal.end
                                : addMinutesToTime(nextStart, 60),
                          }),
                    });
                  }}
                />
              </div>
              <div className="form-row-2">
                <div>
                  <label className="field-label" htmlFor="sched-start">
                    开始时间
                  </label>
                  <input
                    id="sched-start"
                    className="input tabular-nums"
                    type="time"
                    disabled={scheduleTaskModal.allDay}
                    value={scheduleTaskModal.start}
                    onChange={(e) =>
                      setScheduleTaskModal({ ...scheduleTaskModal, start: e.target.value })
                    }
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="sched-end">
                    结束时间
                  </label>
                  <input
                    id="sched-end"
                    className="input tabular-nums"
                    type="time"
                    disabled={scheduleTaskModal.allDay}
                    value={scheduleTaskModal.end}
                    onChange={(e) =>
                      setScheduleTaskModal({ ...scheduleTaskModal, end: e.target.value })
                    }
                  />
                </div>
              </div>
              <div className="cal-duration-pills" role="group" aria-label="快捷时长">
                {(
                  [
                    ['30m', 30],
                    ['1h', 60],
                    ['1.5h', 90],
                    ['2h', 120],
                  ] as const
                ).map(([label, mins]) => {
                  const active =
                    !scheduleTaskModal.allDay &&
                    calcTimeDiffMinutes(scheduleTaskModal.start, scheduleTaskModal.end) === mins;
                  return (
                    <button
                      key={label}
                      type="button"
                      className={`cal-duration-pill${active ? ' is-active' : ''}`}
                      aria-pressed={active}
                      onClick={() => {
                        const nextStart = scheduleTaskModal.start || '09:00';
                        setScheduleTaskModal({
                          ...scheduleTaskModal,
                          allDay: false,
                          start: nextStart,
                          end: addMinutesToTime(nextStart, mins),
                        });
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className={`cal-duration-pill${scheduleTaskModal.allDay ? ' is-active' : ''}`}
                  aria-pressed={scheduleTaskModal.allDay}
                  onClick={() =>
                    setScheduleTaskModal({ ...scheduleTaskModal, allDay: true })
                  }
                >
                  全天
                </button>
              </div>
              <div className="modal-foot">
                <button
                  type="button"
                  className="btn"
                  onClick={() => setScheduleTaskModal(null)}
                >
                  取消
                </button>
                <button type="submit" className="btn btn-primary">
                  确认排入
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Integrated Scheduled Task Block Edit Modal */}
      {taskBlockModal && taskBlockDraft ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="编辑已排期任务"
          data-modal="edit-task-block"
        >
          <div className="modal-card cal-task-modal-card">
            <div className="modal-head cal-task-modal-head">
              <div className="cal-task-modal-heading">
                <label
                  className={`cal-task-done-toggle${taskBlockDraft.done ? ' is-done' : ''}`}
                >
                  <input
                    type="checkbox"
                    className="cal-task-done-checkbox"
                    checked={taskBlockDraft.done}
                    onChange={(e) =>
                      setTaskBlockDraft({ ...taskBlockDraft, done: e.target.checked })
                    }
                    aria-label="标记任务完成"
                  />
                  <span className="cal-task-done-text">
                    {taskBlockDraft.done ? '已完成' : '未完成'}
                  </span>
                </label>
                <h3 className="modal-title cal-task-modal-title">编辑已排期任务</h3>
                {taskBlockModal.item.canEdit === false ? (
                  <span className="pill">仅查看权限</span>
                ) : null}
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭编辑已排期任务"
                onClick={closeTaskBlockModal}
              >
                ✕
              </button>
            </div>

            <form className="form-grid" onSubmit={(e) => void handleSaveTaskBlock(e)}>
              <div className="cal-task-modal-section">
                <div className="cal-task-modal-section-title">排期时段</div>
                <div className="form-row-3">
                  <div>
                    <label className="field-label" htmlFor="cal-tb-date">
                      日期
                    </label>
                    <input
                      id="cal-tb-date"
                      className="input tabular-nums"
                      type="date"
                      value={taskBlockDraft.scheduledDate}
                      onChange={(e) =>
                        setTaskBlockDraft({ ...taskBlockDraft, scheduledDate: e.target.value })
                      }
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="cal-tb-start">
                      开始时间
                    </label>
                    <input
                      id="cal-tb-start"
                      className="input tabular-nums"
                      type="time"
                      disabled={taskBlockDraft.allDay}
                      value={taskBlockDraft.scheduledStart}
                      onChange={(e) =>
                        setTaskBlockDraft({ ...taskBlockDraft, scheduledStart: e.target.value })
                      }
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="cal-tb-end">
                      结束时间
                    </label>
                    <input
                      id="cal-tb-end"
                      className="input tabular-nums"
                      type="time"
                      disabled={taskBlockDraft.allDay}
                      value={taskBlockDraft.scheduledEnd}
                      onChange={(e) =>
                        setTaskBlockDraft({ ...taskBlockDraft, scheduledEnd: e.target.value })
                      }
                    />
                  </div>
                </div>
                <div className="settings-row">
                  <div className="settings-row-info">
                    <div className="settings-row-title">全天任务</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={taskBlockDraft.allDay}
                    aria-label="全天任务"
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (checked) {
                        setTaskBlockDraft({ ...taskBlockDraft, allDay: true });
                        return;
                      }
                      const nextStart = taskBlockDraft.scheduledStart || '09:00';
                      const existingDiff = calcTimeDiffMinutes(
                        nextStart,
                        taskBlockDraft.scheduledEnd
                      );
                      const nextEnd =
                        existingDiff !== null && existingDiff > 0
                          ? taskBlockDraft.scheduledEnd
                          : addMinutesToTime(nextStart, 60);
                      setTaskBlockDraft({
                        ...taskBlockDraft,
                        allDay: false,
                        scheduledStart: nextStart,
                        scheduledEnd: nextEnd,
                      });
                    }}
                  />
                </div>
                <div className="cal-duration-pills" role="group" aria-label="快捷时长">
                  {(
                    [
                      ['30m', 30],
                      ['1h', 60],
                      ['1.5h', 90],
                      ['2h', 120],
                    ] as const
                  ).map(([label, mins]) => {
                    const active = !taskBlockDraft.allDay && taskBlockDurationMinutes === mins;
                    return (
                      <button
                        key={label}
                        type="button"
                        className={`cal-duration-pill${active ? ' is-active' : ''}`}
                        aria-pressed={active}
                        onClick={() => {
                          const nextStart = taskBlockDraft.scheduledStart || '09:00';
                          setTaskBlockDraft({
                            ...taskBlockDraft,
                            allDay: false,
                            scheduledStart: nextStart,
                            scheduledEnd: addMinutesToTime(nextStart, mins),
                          });
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className={`cal-duration-pill${taskBlockDraft.allDay ? ' is-active' : ''}`}
                    aria-pressed={taskBlockDraft.allDay}
                    onClick={() => setTaskBlockDraft({ ...taskBlockDraft, allDay: true })}
                  >
                    全天
                  </button>
                </div>
                {taskBlockConflictTitle ? (
                  <div className="cal-modal-nl-conflict" role="status">
                    与「{taskBlockConflictTitle}」时间重叠
                  </div>
                ) : null}
              </div>

              <div className="cal-task-modal-section">
                <div className="cal-task-modal-section-title">任务信息</div>
                <div>
                  <label className="field-label" htmlFor="cal-tb-title">
                    标题
                  </label>
                  <input
                    id="cal-tb-title"
                    className="input"
                    value={taskBlockDraft.title}
                    onChange={(e) =>
                      setTaskBlockDraft({ ...taskBlockDraft, title: e.target.value })
                    }
                    required
                  />
                </div>
                <div className="form-row-2">
                  <div>
                    <label className="field-label" htmlFor="cal-tb-priority">
                      优先级
                    </label>
                    <select
                      id="cal-tb-priority"
                      className="select"
                      value={taskBlockDraft.priority}
                      onChange={(e) =>
                        setTaskBlockDraft({ ...taskBlockDraft, priority: e.target.value })
                      }
                    >
                      <option value="高">高</option>
                      <option value="中">中</option>
                      <option value="低">低</option>
                    </select>
                  </div>
                  <div>
                    <label className="field-label" htmlFor="cal-tb-project">
                      所属项目
                    </label>
                    <select
                      id="cal-tb-project"
                      className="select"
                      value={taskBlockDraft.projectId}
                      onChange={(e) =>
                        setTaskBlockDraft({ ...taskBlockDraft, projectId: e.target.value })
                      }
                    >
                      <option value="">不关联项目</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="form-row-2">
                  <div>
                    <label className="field-label" htmlFor="cal-tb-due">
                      截止日
                    </label>
                    <input
                      id="cal-tb-due"
                      className="input tabular-nums"
                      type="date"
                      value={taskBlockDraft.dueDate}
                      onChange={(e) =>
                        setTaskBlockDraft({ ...taskBlockDraft, dueDate: e.target.value })
                      }
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="cal-tb-follow">
                      跟进日
                    </label>
                    <input
                      id="cal-tb-follow"
                      className="input tabular-nums"
                      type="date"
                      value={taskBlockDraft.followUpDate}
                      onChange={(e) =>
                        setTaskBlockDraft({ ...taskBlockDraft, followUpDate: e.target.value })
                      }
                    />
                  </div>
                </div>
                <div>
                  <label className="field-label" htmlFor="cal-tb-waiting">
                    等待对象
                  </label>
                  <input
                    id="cal-tb-waiting"
                    className="input"
                    value={taskBlockDraft.waitingFor}
                    onChange={(e) =>
                      setTaskBlockDraft({ ...taskBlockDraft, waitingFor: e.target.value })
                    }
                    placeholder="例如：等待客户确认报价"
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="cal-tb-note">
                    备注
                  </label>
                  <VoiceTextarea
                    id="cal-tb-note"
                    rows={3}
                    value={taskBlockDraft.note}
                    onChange={(nextVal) =>
                      setTaskBlockDraft({ ...taskBlockDraft, note: nextVal })
                    }
                    projectId={taskBlockDraft.projectId || null}
                  />
                </div>
              </div>

              <div className="modal-foot modal-foot-split cal-task-modal-foot">
                <div className="cal-task-modal-left-actions">
                  {taskBlockModal.item.canEdit !== false ? (
                    <button
                      type="button"
                      className="btn cal-task-unschedule-btn"
                      onClick={() => void handleUnscheduleTaskBlock()}
                    >
                      取消排期
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn cal-task-ai-btn"
                    onClick={handleAskAssistantRescheduleTaskBlock}
                  >
                    交给个人 Agent 重排
                  </button>
                </div>
                <div className="cal-modal-actions">
                  <button type="button" className="btn" onClick={closeTaskBlockModal}>
                    {taskBlockModal.item.canEdit === false ? '关闭' : '取消'}
                  </button>
                  {taskBlockModal.item.canEdit !== false ? (
                    <button type="submit" className="btn btn-primary">
                      保存修改
                    </button>
                  ) : null}
                </div>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Concurrent / All-Day Overflow Modal */}
      {overflowModal ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="并发事项清单"
          data-modal="calendar-overflow"
        >
          <div className="modal-card cal-overflow-modal-card">
            <div className="modal-head">
              <h3 className="modal-title">{overflowModal.title}</h3>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭并发事项清单"
                onClick={() => setOverflowModal(null)}
              >
                ✕
              </button>
            </div>
            <div className="cal-overflow-list">
              {overflowModal.items.map((snapshotItem) => {
                const it = rangeItems.find((x) => x.id === snapshotItem.id) ?? snapshotItem;
                const taskRow =
                  it.kind === 'task_block' ? taskById.get(it.masterId) : undefined;
                const isDone =
                  it.kind === 'task_block' && (taskRow?.status ?? it.status) === 'done';
                const timeLabel =
                  it.kind === 'task_block'
                    ? it.allDay || !it.startTime
                      ? '全天任务'
                      : `${it.startTime}${it.endTime ? `–${it.endTime}` : ''}`
                    : it.allDay || !it.startTime
                      ? '全天'
                      : `${it.startTime}${it.endTime ? `–${it.endTime}` : ''}`;
                return (
                  <div key={it.id} className="cal-overflow-item" data-overflow-item-kind={it.kind}>
                    {it.kind === 'task_block' ? (
                      <button
                        type="button"
                        className={`cal-mini-check${isDone ? ' checked' : ''}`}
                        aria-label={`勾选任务 ${it.title}`}
                        onClick={(e) => void toggleTaskBlockDone(e, it)}
                      >
                        {isDone ? '✓' : ''}
                      </button>
                    ) : null}
                    <div className="cal-overflow-item-main">
                      <div className="cal-overflow-item-top">
                        <span className="pill cal-overflow-item-time tabular-nums">
                          {timeLabel}
                        </span>
                        {it.readOnly ? <LockIcon /> : null}
                      </div>
                      <div className="cal-overflow-item-title">{it.title}</div>
                    </div>
                    <div className="cal-overflow-item-actions">
                      {it.kind === 'task_block' ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              setOverflowModal(null);
                              openTaskBlockModal(it);
                            }}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm cal-overflow-unschedule-btn"
                            onClick={() => void handleUnscheduleOverflowTaskBlock(it)}
                          >
                            取消排期
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setOverflowModal(null);
                            openItem(it);
                          }}
                        >
                          查看 / 编辑
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {/* Event / Task Block Detail & Action Modal */}
      {editingItem ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="日程详情">
          <div className="modal-card">
            <div className="modal-head">
              <h3 className="modal-title">{editingItem.title}</h3>
              <button type="button" className="icon-btn" onClick={closeDetailModal}>
                ✕
              </button>
            </div>
            {eventEditMode &&
            editEventDraft &&
            editingItem.kind === 'event' &&
            !editingItem.readOnly &&
            editingItem.canEdit !== false ? (
              <form className="form-grid" onSubmit={(e) => void saveEditedEvent(e)}>
                {editingItem.kind === 'event' &&
                (editingItem.isRecurringInstance || editingItem.rrule) ? (
                  <div className="cal-recurring-notice" role="note">
                    这是重复日程，编辑、拖拽或删除将同步作用于整个重复系列。
                  </div>
                ) : null}
                <div>
                  <label className="field-label" htmlFor="cal-edit-title">
                    日程标题
                  </label>
                  <input
                    id="cal-edit-title"
                    className="input"
                    value={editEventDraft.title}
                    onChange={(e) => setEditEventDraft({ ...editEventDraft, title: e.target.value })}
                    required
                    autoFocus
                  />
                </div>
                <div className="form-row-2">
                  <div>
                    <label className="field-label" htmlFor="cal-edit-sd">
                      开始日期
                    </label>
                    <input
                      id="cal-edit-sd"
                      className="input tabular-nums"
                      type="date"
                      value={editEventDraft.startDate}
                      onChange={(e) =>
                        setEditEventDraft({
                          ...editEventDraft,
                          startDate: e.target.value,
                          endDate:
                            editEventDraft.endDate < e.target.value ? e.target.value : editEventDraft.endDate,
                        })
                      }
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="cal-edit-ed">
                      结束日期
                    </label>
                    <input
                      id="cal-edit-ed"
                      className="input tabular-nums"
                      type="date"
                      min={editEventDraft.startDate}
                      value={editEventDraft.endDate}
                      onChange={(e) => setEditEventDraft({ ...editEventDraft, endDate: e.target.value })}
                    />
                  </div>
                </div>
                <div className="settings-row">
                  <div className="settings-row-info">
                    <div className="settings-row-title">全天日程</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={editEventDraft.allDay}
                    aria-label="全天日程"
                    onChange={(e) => setEditEventDraft({ ...editEventDraft, allDay: e.target.checked })}
                  />
                </div>
                <div className="form-row-2">
                  <div>
                    <label className="field-label" htmlFor="cal-edit-st">
                      开始时间
                    </label>
                    <input
                      id="cal-edit-st"
                      className="input tabular-nums"
                      type="time"
                      disabled={editEventDraft.allDay}
                      value={editEventDraft.startTime}
                      onChange={(e) => setEditEventDraft({ ...editEventDraft, startTime: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="cal-edit-et">
                      结束时间
                    </label>
                    <input
                      id="cal-edit-et"
                      className="input tabular-nums"
                      type="time"
                      disabled={editEventDraft.allDay}
                      value={editEventDraft.endTime}
                      onChange={(e) => setEditEventDraft({ ...editEventDraft, endTime: e.target.value })}
                    />
                  </div>
                </div>
                <div className="form-row-2">
                  <div>
                    <label className="field-label" htmlFor="cal-edit-cat">
                      分类
                    </label>
                    <select
                      id="cal-edit-cat"
                      className="select"
                      value={editEventDraft.category}
                      onChange={(e) => setEditEventDraft({ ...editEventDraft, category: e.target.value })}
                    >
                      <option value="work">工作</option>
                      <option value="meeting">会议</option>
                      <option value="deadline">截止里程碑</option>
                      <option value="personal">个人</option>
                      <option value="other">其他</option>
                    </select>
                  </div>
                  <div>
                    <label className="field-label" htmlFor="cal-edit-project">
                      关联项目
                    </label>
                    <select
                      id="cal-edit-project"
                      className="select"
                      value={editEventDraft.projectId}
                      onChange={(e) => setEditEventDraft({ ...editEventDraft, projectId: e.target.value })}
                    >
                      <option value="">不关联项目</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="form-row-2">
                  <div>
                    <label className="field-label" htmlFor="cal-edit-loc">
                      地点
                    </label>
                    <input
                      id="cal-edit-loc"
                      className="input"
                      value={editEventDraft.location}
                      onChange={(e) => setEditEventDraft({ ...editEventDraft, location: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="cal-edit-url">
                      会议链接
                    </label>
                    <input
                      id="cal-edit-url"
                      className="input"
                      value={editEventDraft.meetingUrl}
                      onChange={(e) => setEditEventDraft({ ...editEventDraft, meetingUrl: e.target.value })}
                      placeholder="https://..."
                    />
                  </div>
                </div>
                <div>
                  <label className="field-label" htmlFor="cal-edit-rrule">
                    重复规则
                  </label>
                  <select
                    id="cal-edit-rrule"
                    className="select"
                    value={editEventDraft.rrule}
                    onChange={(e) => setEditEventDraft({ ...editEventDraft, rrule: e.target.value })}
                  >
                    <option value="">不重复</option>
                    <option value="FREQ=DAILY">每天</option>
                    <option value="FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR">每个工作日</option>
                    <option value="FREQ=WEEKLY">每周</option>
                    <option value="FREQ=MONTHLY">每月</option>
                    {editEventDraft.rrule &&
                    !['FREQ=DAILY', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'FREQ=WEEKLY', 'FREQ=MONTHLY'].includes(
                      editEventDraft.rrule
                    ) ? (
                      <option value={editEventDraft.rrule}>{editEventDraft.rrule}（自定义）</option>
                    ) : null}
                  </select>
                </div>
                <div>
                  <label className="field-label" htmlFor="cal-edit-note">
                    备注
                  </label>
                  <VoiceTextarea
                    id="cal-edit-note"
                    rows={3}
                    value={editEventDraft.note}
                    onChange={(nextVal) => setEditEventDraft({ ...editEventDraft, note: nextVal })}
                    projectId={editEventDraft.projectId || null}
                  />
                </div>
                <div className="modal-foot">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setEventEditMode(false);
                      setEditEventDraft(null);
                    }}
                  >
                    取消
                  </button>
                  <button type="submit" className="btn btn-primary">
                    保存修改
                  </button>
                </div>
              </form>
            ) : (
              <>
                <div className="section-stack">
                  {editingItem.kind === 'event' &&
                  (editingItem.isRecurringInstance || editingItem.rrule) ? (
                    <div className="cal-recurring-notice" role="note">
                      这是重复日程，编辑、拖拽或删除将同步作用于整个重复系列。
                    </div>
                  ) : null}
                  <div className="toolbar-group">
                    {editingItem.kind === 'task_block' ? (
                      <>
                        <span className="pill pill-orange">已排期任务</span>
                        {editingItem.canEdit === false ? (
                          <span className="pill">仅查看权限</span>
                        ) : null}
                      </>
                    ) : editingItem.readOnly ? (
                      <span className="pill">外部同步 · 只读</span>
                    ) : editingItem.canEdit === false ? (
                      <span className="pill">仅查看权限</span>
                    ) : (
                      <span className="pill pill-blue">个人日程</span>
                    )}
                    <span className="pill tabular-nums">
                      {editingItem.startDate}
                      {editingItem.endDate !== editingItem.startDate ? ` ~ ${editingItem.endDate}` : ''}
                    </span>
                    {!editingItem.allDay && editingItem.startTime ? (
                      <span className="pill tabular-nums">
                        {editingItem.startTime}
                        {editingItem.endTime ? ` - ${editingItem.endTime}` : ''}
                      </span>
                    ) : null}
                  </div>

                  {editingItem.location ? <div className="small">地点：{editingItem.location}</div> : null}
                  {editingItem.meetingUrl ? (
                    <div className="small">
                      会议链接：{' '}
                      <a href={editingItem.meetingUrl} target="_blank" rel="noopener noreferrer">
                        {editingItem.meetingUrl}
                      </a>
                    </div>
                  ) : null}
                  {editingItem.rrule ? (
                    <div className="small muted">重复规则：{editingItem.rrule}</div>
                  ) : null}
                  {editingItem.note ? <div className="small">{editingItem.note}</div> : null}
                </div>

                <div className="modal-foot">
                  {editingItem.kind === 'task_block' ? (
                    editingItem.canEdit !== false ? (
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => void handleUnscheduleTaskFromDetail(editingItem)}
                      >
                        取消排期
                      </button>
                    ) : null
                  ) : !editingItem.readOnly && editingItem.canEdit !== false ? (
                    <>
                      <button type="button" className="btn" onClick={() => startEditEvent(editingItem)}>
                        编辑日程
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => void handleDeleteEvent(editingItem)}
                      >
                        删除日程
                      </button>
                    </>
                  ) : null}
                  <button type="button" className="btn" onClick={closeDetailModal}>
                    关闭
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
