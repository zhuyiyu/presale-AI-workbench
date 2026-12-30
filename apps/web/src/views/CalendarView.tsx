import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getDayBadge,
  getLunchSlotRange,
  isChinaWorkday,
  isHourWorking,
  normalizeHolidayOverrides,
  normalizeWorkSchedulePrefs,
  parseNaturalLanguageSchedule,
  sortTasksByCriticalDate,
} from '@workbench/shared';
import { apiFetch, todayYmdLocal } from '../lib/api';
import { quoteBodyAttrs } from '../lib/selection-quote';
import {
  CALENDAR_DND_MIME,
  buildMonthGrid,
  buildWeekDays,
  calendarEventDurationMinutes,
  canDragCalendarItem,
  canToggleCalendarTaskDone,
  eventAccentClass,
  findLocalConflicts,
  formatCalendarPeriodLabel,
  isCrossDayEventPayload,
  isInternalCalendarDragTypes,
  isTimedColumnDropAllowed,
  layoutDayTimedItems,
  resolveEventDropDates,
  resolveMonthDropSchedule,
  resolveTimedColumnDrop,
  shouldInitiateItemDragStart,
  shiftMonthYmd,
  shiftYmd,
} from '../lib/calendar-grid';
import type { PositionedTimelineItem } from '../lib/calendar-grid';
import type { CalendarItem, TaskItem } from '../lib/types';
import { useWorkbench } from '../store/useWorkbenchStore';
import { GripIcon } from '../components/Icons';
import { CalendarHeader } from '../components/calendar/CalendarHeader';
import { CalendarMonthGrid } from '../components/calendar/CalendarMonthGrid';
import { CalendarPoolDrawer } from '../components/calendar/CalendarPoolDrawer';
import {
  CalendarModals,
  EVENT_CATEGORY_ZH,
  LockIcon,
  WEEKDAY_HEADERS,
  addMinutesToTime,
  calcTimeDiffMinutes,
  formatDurationLabel,
  handleQuoteDraggableMouseDown,
  hasRecognizedSchedule,
  itemSourceLabel,
  resolveSlotConflictTitle,
  resolveTimeConflictTitle,
  slotToTime,
  useCalendarQuoteSelectionGuard,
} from '../components/calendar/CalendarModals';
import type {
  CalendarDragPayload,
  CalendarDropPreview,
  CalendarViewMode,
  CreateEventDraft,
  EditEventDraft,
  OverflowModalState,
  ScheduleTaskModalState,
  TaskBlockDraft,
  TaskBlockModalState,
} from '../components/calendar/CalendarModals';

interface ResizeState {
  itemId: string;
  item: CalendarItem;
  edge: 'top' | 'bottom';
  startClientY: number;
  slotHeight: number;
  origStartSlot: number;
  origSpanSlots: number;
  previewStartSlot: number;
  previewSpanSlots: number;
  moved: boolean;
}

const HOURS_24 = Array.from({ length: 24 }, (_, i) => i);

export function CalendarView() {
  const {
    projects,
    tasks,
    events: storeEvents,
    assistantOpen,
    setAssistantOpen,
    setAssistantDraftPrefill,
    setAssistantFocusRound,
    setAssistantAutoSend,
    setCalendarRange,
    setFocusedEntity,
    refreshSlice,
    highlightedId,
    runAction,
    settings,
    showToast,
  } = useWorkbench();

  const today = todayYmdLocal();
  const [viewMode, setViewMode] = useState<CalendarViewMode>(() =>
    typeof window !== 'undefined' && window.innerWidth <= 768 ? 'day' : 'week'
  );
  const [anchorYmd, setAnchorYmd] = useState<string>(today);
  const [poolOpen, setPoolOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1600 : false
  );
  const [isWideViewport, setIsWideViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1600 : true
  );
  const [rangeItems, setRangeItems] = useState<CalendarItem[]>([]);
  const [loadingRange, setLoadingRange] = useState(false);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);
  const [nowSlot, setNowSlot] = useState<number>(() => {
    const now = new Date();
    return Math.floor((now.getHours() * 60 + now.getMinutes()) / 15);
  });
  const [draggingCalendarItem, setDraggingCalendarItem] =
    useState<CalendarDragPayload | null>(null);
  const [isDraggingBody, setIsDraggingBody] = useState(false);
  const [dropPreview, setDropPreview] = useState<CalendarDropPreview | null>(null);

  // Modals: Event create/edit/detail & Task touch-friendly schedule
  const [editingItem, setEditingItem] = useState<CalendarItem | null>(null);
  const [eventEditMode, setEventEditMode] = useState(false);
  const [editEventDraft, setEditEventDraft] = useState<EditEventDraft | null>(null);
  const [createDraft, setCreateDraft] = useState<CreateEventDraft | null>(null);
  const [scheduleTaskModal, setScheduleTaskModal] = useState<ScheduleTaskModalState | null>(null);
  const [taskBlockModal, setTaskBlockModal] = useState<TaskBlockModalState | null>(null);
  const [taskBlockDraft, setTaskBlockDraft] = useState<TaskBlockDraft | null>(null);
  const [overflowModal, setOverflowModal] = useState<OverflowModalState | null>(null);
  const [resizeState, setResizeState] = useState<ResizeState | null>(null);
  const [smartScheduleBusy, setSmartScheduleBusy] = useState(false);

  const timeScrollRef = useRef<HTMLDivElement | null>(null);
  const manualTimeOverrideRef = useRef(false);
  const resizeStateRef = useRef<ResizeState | null>(null);
  const suppressClickUntilRef = useRef(0);
  const isSelectionDragClick = useCalendarQuoteSelectionGuard();
  const dragRafRef = useRef<number | null>(null);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  // China statutory holidays / makeup workdays + custom work schedule & lunch break
  const workSchedule = useMemo(
    () => normalizeWorkSchedulePrefs(settings.work_schedule),
    [settings.work_schedule]
  );
  const holidayOverrides = useMemo(
    () => normalizeHolidayOverrides(settings.calendar_holidays),
    [settings.calendar_holidays]
  );
  const lunchRange = useMemo(() => getLunchSlotRange(workSchedule), [workSchedule]);

  const taskBlockDurationMinutes = useMemo(() => {
    if (!taskBlockDraft || taskBlockDraft.allDay) return null;
    return calcTimeDiffMinutes(taskBlockDraft.scheduledStart, taskBlockDraft.scheduledEnd);
  }, [taskBlockDraft]);

  const taskBlockConflictTitle = useMemo(() => {
    if (!taskBlockModal || !taskBlockDraft) return null;
    const d = taskBlockDraft;
    if (d.allDay || !d.scheduledDate || !d.scheduledStart) return null;
    const title = resolveTimeConflictTitle(
      rangeItems,
      taskBlockModal.item.masterId,
      d.scheduledDate,
      d.scheduledStart,
      d.scheduledEnd
    );
    return title || null;
  }, [taskBlockModal, taskBlockDraft, rangeItems]);

  // Compute active date range for current viewMode + anchorYmd
  const monthGrid = useMemo(() => buildMonthGrid(anchorYmd, today), [anchorYmd, today]);
  const weekData = useMemo(() => buildWeekDays(anchorYmd, today), [anchorYmd, today]);

  const activeRange = useMemo(() => {
    if (viewMode === 'month') return { from: monthGrid.from, to: monthGrid.to };
    if (viewMode === 'week') return { from: weekData.from, to: weekData.to };
    return { from: anchorYmd, to: anchorYmd };
  }, [viewMode, monthGrid.from, monthGrid.to, weekData.from, weekData.to, anchorYmd]);

  const fetchRange = useCallback(async () => {
    setLoadingRange(true);
    try {
      const res = await apiFetch<{ items: CalendarItem[] }>(
        `/api/calendar/range?from=${activeRange.from}&to=${activeRange.to}`
      );
      setRangeItems(res.items);
    } catch {
      setRangeItems([]);
    } finally {
      setLoadingRange(false);
    }
  }, [activeRange.from, activeRange.to]);

  const openQuickCreateModal = useCallback((date: string, hour?: number) => {
    manualTimeOverrideRef.current = false;
    const startTime = hour !== undefined ? `${String(hour).padStart(2, '0')}:00` : '10:00';
    const endTime = hour !== undefined ? `${String(Math.min(23, hour + 1)).padStart(2, '0')}:00` : '11:00';
    setCreateDraft({
      title: '',
      startDate: date,
      endDate: date,
      startTime,
      endTime,
      allDay: hour === undefined,
      category: 'work',
      projectId: '',
      rrule: '',
    });
  }, []);

  const endDragCleanup = useCallback(() => {
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    setDraggingCalendarItem(null);
    setIsDraggingBody(false);
    setDropPreview(null);
    setDropTargetKey(null);
  }, []);

  // Event detail modal: always leave edit mode when the modal closes or switches item.
  useEffect(() => {
    setEventEditMode(false);
    setEditEventDraft(null);
  }, [editingItem?.id]);

  // Mobile <= 768px: default to day view and auto-switch week -> day when entering mobile width
  useEffect(() => {
    const mqMobile = window.matchMedia('(max-width: 768px)');
    let wasMobile = mqMobile.matches;
    const handleMobileChange = () => {
      const isMobile = mqMobile.matches;
      if (isMobile && !wasMobile) {
        setViewMode((mode) => (mode === 'week' ? 'day' : mode));
      }
      wasMobile = isMobile;
    };
    mqMobile.addEventListener('change', handleMobileChange);
    window.addEventListener('resize', handleMobileChange);
    return () => {
      mqMobile.removeEventListener('change', handleMobileChange);
      window.removeEventListener('resize', handleMobileChange);
    };
  }, []);

  // >= 1600px: task pool docks as second column; below 1600px it becomes a floating right drawer
  useEffect(() => {
    const mqWide = window.matchMedia('(min-width: 1600px)');
    const handleWideChange = () => setIsWideViewport(mqWide.matches);
    mqWide.addEventListener('change', handleWideChange);
    window.addEventListener('resize', handleWideChange);
    handleWideChange();
    return () => {
      mqWide.removeEventListener('change', handleWideChange);
      window.removeEventListener('resize', handleWideChange);
    };
  }, []);

  // Keyboard shortcut: N / C opens New Event modal when not typing and no modal is open
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key !== 'n' && key !== 'c') return;
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable
        ) {
          return;
        }
      }
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      openQuickCreateModal(anchorYmd, 10);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [anchorYmd, openQuickCreateModal]);

  // Current time indicator slot (0..95), refreshed every minute
  useEffect(() => {
    const tick = () => {
      const now = new Date();
      setNowSlot(Math.floor((now.getHours() * 60 + now.getMinutes()) / 15));
    };
    const timer = window.setInterval(tick, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // Always clear drag state if the browser cancels or ends a drag outside the grid
  useEffect(() => {
    const handleWindowDragEnd = () => {
      endDragCleanup();
    };
    window.addEventListener('dragend', handleWindowDragEnd);
    return () => window.removeEventListener('dragend', handleWindowDragEnd);
  }, [endDragCleanup]);

  // WP2.1: expose the visible calendar range to the AI assistant's uiContext
  useEffect(() => {
    setCalendarRange({ from: activeRange.from, to: activeRange.to });
    return () => setCalendarRange(null);
  }, [activeRange.from, activeRange.to, setCalendarRange]);

  // Refresh whenever active range changes OR store events/tasks mutate (SSE / actions)
  useEffect(() => {
    void fetchRange();
  }, [fetchRange, storeEvents, tasks]);

  // Scroll timeline to 08:00 when entering week/day view
  useEffect(() => {
    if ((viewMode === 'week' || viewMode === 'day') && timeScrollRef.current) {
      timeScrollRef.current.scrollTop = 8 * 56;
    }
  }, [viewMode]);

  // Unscheduled open tasks for right-hand task pool
  const unscheduledTasks = useMemo(() => {
    const open = tasks.filter(
      (t) => t.status !== 'done' && t.status !== 'cancelled' && !t.scheduled_date
    );
    return sortTasksByCriticalDate(open, today);
  }, [tasks, today]);

  // Silent chrono-node NL detection inside the New Event modal title input
  const createParsed = useMemo(() => {
    if (!createDraft || !createDraft.title.trim()) return null;
    return parseNaturalLanguageSchedule(createDraft.title, new Date());
  }, [createDraft?.title]);

  // Sync recognized schedule into date/time/allDay/rrule unless the user manually edited them
  useEffect(() => {
    if (!createDraft || !createParsed || !hasRecognizedSchedule(createParsed)) return;
    if (manualTimeOverrideRef.current) return;
    setCreateDraft((prev) => {
      if (!prev) return prev;
      const nextStartDate = createParsed.startDate;
      const nextEndDate = createParsed.endDate || nextStartDate;
      const nextStartTime = createParsed.allDay
        ? prev.startTime
        : createParsed.startTime || prev.startTime;
      const nextEndTime = createParsed.allDay ? prev.endTime : createParsed.endTime || prev.endTime;
      const nextAllDay = createParsed.allDay;
      const nextRrule = createParsed.rrule;
      if (
        prev.startDate === nextStartDate &&
        prev.endDate === nextEndDate &&
        prev.startTime === nextStartTime &&
        prev.endTime === nextEndTime &&
        prev.allDay === nextAllDay &&
        prev.rrule === nextRrule
      ) {
        return prev;
      }
      return {
        ...prev,
        startDate: nextStartDate,
        endDate: nextEndDate,
        startTime: nextStartTime,
        endTime: nextEndTime,
        allDay: nextAllDay,
        rrule: nextRrule,
      };
    });
  }, [createParsed]);

  const createConflicts = useMemo(() => {
    if (!createDraft) return [];
    return findLocalConflicts(rangeItems, createDraft);
  }, [createDraft, rangeItems]);

  const markManualTimeOverride = () => {
    manualTimeOverrideRef.current = true;
  };

  const closeDetailModal = () => {
    setEditingItem(null);
    setEventEditMode(false);
    setEditEventDraft(null);
    setFocusedEntity(null);
  };

  const startEditEvent = (item: CalendarItem) => {
    setEditEventDraft({
      title: item.title,
      startDate: item.startDate,
      endDate: item.endDate || item.startDate,
      startTime: item.startTime,
      endTime: item.endTime,
      allDay: item.allDay,
      category: item.category || 'work',
      projectId: item.projectId ?? '',
      location: item.location,
      meetingUrl: item.meetingUrl,
      rrule: item.rrule,
      note: item.note,
    });
    setEventEditMode(true);
  };

  const saveEditedEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem || !editEventDraft || !editEventDraft.title.trim()) return;
    const d = editEventDraft;
    await runAction(
      'event.update',
      {
        id: editingItem.masterId,
        title: d.title.trim(),
        // Recurring instances: only send dates the user actually changed, so the master series is not shifted.
        ...(d.startDate !== editingItem.startDate ? { startDate: d.startDate } : {}),
        ...(d.endDate !== (editingItem.endDate || editingItem.startDate)
          ? { endDate: d.endDate || d.startDate }
          : {}),
        startTime: d.allDay ? '' : d.startTime,
        endTime: d.allDay ? '' : d.endTime,
        allDay: d.allDay,
        category: d.category,
        projectId: d.projectId || null,
        location: d.location,
        meetingUrl: d.meetingUrl,
        rrule: d.rrule,
        note: d.note,
      },
      { baseVersion: editingItem.version, toastMessage: '日程已更新' }
    );
    closeDetailModal();
    await fetchRange();
  };

  const handleDeleteEvent = async (item: CalendarItem) => {
    if (
      item.kind === 'event' &&
      (item.isRecurringInstance || item.rrule) &&
      !window.confirm('确定删除整个重复日程系列吗？')
    ) {
      return;
    }
    await runAction(
      'event.delete',
      { id: item.masterId },
      { baseVersion: item.version, toastMessage: '已删除日程' }
    );
    closeDetailModal();
    await fetchRange();
  };

  const handleUnscheduleTaskFromDetail = async (item: CalendarItem) => {
    const taskRow = taskById.get(item.masterId);
    await runAction(
      'task.schedule_block',
      {
        id: item.masterId,
        scheduledDate: '',
        scheduledStart: '',
        scheduledEnd: '',
      },
      {
        baseVersion: taskRow?.version ?? item.version,
        toastMessage: '已移回待排期任务池',
      }
    );
    closeDetailModal();
    await fetchRange();
  };

  const handleCreateEvent = async () => {
    if (!createDraft) return;
    const parsedNow = createDraft.title.trim()
      ? parseNaturalLanguageSchedule(createDraft.title, new Date())
      : null;
    const hasNl = Boolean(parsedNow && hasRecognizedSchedule(parsedNow));
    const finalTitle =
      hasNl && parsedNow && parsedNow.title.trim()
        ? parsedNow.title.trim()
        : createDraft.title.trim();
    if (!finalTitle) return;
    const useParsedFields = hasNl && parsedNow !== null && !manualTimeOverrideRef.current;
    const startDate = useParsedFields
      ? parsedNow.startDate
      : createDraft.startDate || today;
    const endDate = useParsedFields
      ? parsedNow.endDate || parsedNow.startDate
      : createDraft.endDate || startDate;
    const allDay = useParsedFields ? parsedNow.allDay : createDraft.allDay;
    const startTime = allDay
      ? ''
      : useParsedFields
        ? parsedNow.startTime || createDraft.startTime
        : createDraft.startTime;
    const endTime = allDay
      ? ''
      : useParsedFields
        ? parsedNow.endTime || createDraft.endTime
        : createDraft.endTime;
    const rrule = useParsedFields ? parsedNow.rrule : createDraft.rrule;
    await runAction(
      'event.create',
      {
        title: finalTitle,
        startDate,
        endDate,
        startTime,
        endTime,
        allDay,
        category: createDraft.category,
        projectId: createDraft.projectId || null,
        rrule,
      },
      { toastMessage: `已创建日程「${finalTitle}」` }
    );
    setCreateDraft(null);
    setAnchorYmd(startDate);
    await fetchRange();
  };

  const handleAskAssistantToParse = () => {
    setCreateDraft(null);
    setAssistantOpen(true);
    setAssistantDraftPrefill(
      '请帮我把下面这段会议通知拆解成日程（标题、日期、起止时间、地点），生成待确认建议：\n'
    );
  };

  // Period navigation
  const navigatePeriod = (dir: -1 | 0 | 1) => {
    if (dir === 0) {
      setAnchorYmd(today);
      return;
    }
    if (viewMode === 'month') {
      setAnchorYmd((cur) => shiftMonthYmd(cur, dir));
    } else if (viewMode === 'week') {
      setAnchorYmd((cur) => shiftYmd(cur, dir * 7));
    } else {
      setAnchorYmd((cur) => shiftYmd(cur, dir));
    }
  };

  const periodTitle = useMemo(
    () => formatCalendarPeriodLabel(viewMode, anchorYmd, weekData.from, weekData.to),
    [viewMode, anchorYmd, weekData.from, weekData.to]
  );

  // HTML5 Drag & Drop helpers
  const startDrag = (e: React.DragEvent, payload: CalendarDragPayload) => {
    if (!shouldInitiateItemDragStart(e.target, e.dataTransfer.types)) {
      return;
    }
    e.dataTransfer.setData(CALENDAR_DND_MIME, JSON.stringify(payload));
    e.dataTransfer.effectAllowed = 'move';
    setDraggingCalendarItem(payload);
    setDropPreview(null);
    setDropTargetKey(null);
    if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
    dragRafRef.current = requestAnimationFrame(() => {
      dragRafRef.current = null;
      setIsDraggingBody(true);
    });
  };

  const parseDragPayload = (e: React.DragEvent): CalendarDragPayload | null => {
    const raw = e.dataTransfer.getData(CALENDAR_DND_MIME);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as {
          kind?: string;
          id?: unknown;
          version?: unknown;
          durationMinutes?: unknown;
          origDate?: unknown;
          origEndDate?: unknown;
          origStart?: unknown;
          origEnd?: unknown;
          grabDate?: unknown;
          allDaySource?: unknown;
          isRecurring?: unknown;
        };
        const normalizedKind =
          parsed.kind === 'unscheduled_task' ? 'pool_task' : parsed.kind;
        if (
          typeof parsed.id === 'string' &&
          (normalizedKind === 'event' ||
            normalizedKind === 'task_block' ||
            normalizedKind === 'pool_task')
        ) {
          return {
            kind: normalizedKind,
            id: parsed.id,
            version: typeof parsed.version === 'number' ? parsed.version : 1,
            durationMinutes:
              typeof parsed.durationMinutes === 'number' ? parsed.durationMinutes : 60,
            origDate: typeof parsed.origDate === 'string' ? parsed.origDate : undefined,
            origEndDate: typeof parsed.origEndDate === 'string' ? parsed.origEndDate : undefined,
            origStart: typeof parsed.origStart === 'string' ? parsed.origStart : undefined,
            origEnd: typeof parsed.origEnd === 'string' ? parsed.origEnd : undefined,
            grabDate: typeof parsed.grabDate === 'string' ? parsed.grabDate : undefined,
            allDaySource:
              typeof parsed.allDaySource === 'boolean' ? parsed.allDaySource : undefined,
            isRecurring:
              typeof parsed.isRecurring === 'boolean' ? parsed.isRecurring : undefined,
          };
        }
      } catch {
        // Ignore malformed external payloads and fall back to the live drag state.
      }
    }
    return draggingCalendarItem;
  };

  const handleDayColumnDragOver = (e: React.DragEvent<HTMLDivElement>, date: string) => {
    if (
      (!isInternalCalendarDragTypes(e.dataTransfer?.types) && !draggingCalendarItem) ||
      (draggingCalendarItem && !isTimedColumnDropAllowed(draggingCalendarItem))
    ) {
      setDropPreview((prev) => (prev ? null : prev));
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const colRect = e.currentTarget.getBoundingClientRect();
    const slotHeight = colRect.height / 96 || 14;
    const startSlot = Math.max(
      0,
      Math.min(95, Math.floor((e.clientY - colRect.top) / slotHeight))
    );
    const durMin = Math.max(15, draggingCalendarItem?.durationMinutes ?? 60);
    const spanSlots = Math.max(1, Math.min(96 - startSlot, Math.round(durMin / 15)));
    setDropPreview((prev) => {
      if (
        prev &&
        prev.date === date &&
        prev.startSlot === startSlot &&
        prev.spanSlots === spanSlots
      ) {
        return prev;
      }
      return { date, startSlot, spanSlots };
    });
  };

  const handleDayColumnDragLeave = (e: React.DragEvent<HTMLDivElement>, date: string) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDropPreview((prev) => (prev && prev.date === date ? null : prev));
    }
  };

  const handleDayColumnDrop = async (e: React.DragEvent<HTMLDivElement>, date: string) => {
    e.preventDefault();
    const colRect = e.currentTarget.getBoundingClientRect();
    const slotHeight = colRect.height / 96 || 14;
    const startSlot = Math.max(
      0,
      Math.min(95, Math.floor((e.clientY - colRect.top) / slotHeight))
    );
    const drag = parseDragPayload(e);
    endDragCleanup();
    if (!drag) return;
    const plan = resolveTimedColumnDrop(drag, date, startSlot);
    if (plan.action !== 'move') return;
    const nextStart = plan.startTime;
    const nextEnd = plan.endTime;

    if (drag.kind === 'event' && drag.isRecurring) {
      if (
        !window.confirm('重复日程：修改会作用于整个系列，继续？')
      ) {
        return;
      }
    }

    const conflictTitle = resolveTimeConflictTitle(rangeItems, drag.id, date, nextStart, nextEnd);

    if (drag.kind === 'event') {
      await runAction(
        'event.move',
        {
          id: drag.id,
          startDate: plan.startDate,
          endDate: plan.endDate,
          startTime: nextStart,
          endTime: nextEnd,
          allDay: false,
        },
        {
          baseVersion: drag.version,
          toastMessage: conflictTitle
            ? `日程已调整至 ${plan.startDate} ${nextStart}–${nextEnd}（与「${conflictTitle}」重叠）`
            : `日程已调整至 ${plan.startDate} ${nextStart}–${nextEnd}`,
        }
      );
    } else {
      await runAction(
        'task.schedule_block',
        {
          id: drag.id,
          scheduledDate: plan.startDate,
          scheduledStart: nextStart,
          scheduledEnd: nextEnd,
        },
        {
          baseVersion: drag.version,
          toastMessage: conflictTitle
            ? `已排期至 ${plan.startDate} ${nextStart}–${nextEnd}（与「${conflictTitle}」重叠）`
            : `已排期至 ${plan.startDate} ${nextStart}–${nextEnd}`,
        }
      );
    }
    await fetchRange();
  };

  const handleDropOnTarget = async (
    e: React.DragEvent,
    targetDate: string,
    targetHour?: number
  ) => {
    e.preventDefault();
    const payload = parseDragPayload(e);
    endDragCleanup();
    if (!payload) return;

    const plan = resolveMonthDropSchedule(payload, targetDate, targetHour);
    if (plan.skip) return;

    const { scheduledStart: startTime, scheduledEnd: endTime } = plan;

    if (payload.kind === 'pool_task' || payload.kind === 'task_block') {
      await runAction(
        'task.schedule_block',
        {
          id: payload.id,
          scheduledDate: targetDate,
          scheduledStart: startTime,
          scheduledEnd: endTime,
        },
        {
          baseVersion: payload.version,
          toastMessage: startTime
            ? `已排期至 ${targetDate} ${startTime}-${endTime}`
            : `已排期至 ${targetDate} 全天`,
        }
      );
      await fetchRange();
    } else if (payload.kind === 'event') {
      if (targetHour !== undefined && !isTimedColumnDropAllowed(payload)) return;
      const dropDates =
        targetHour === undefined
          ? resolveEventDropDates(payload, targetDate)
          : { skip: false as const, startDate: targetDate, endDate: targetDate };
      if (dropDates.skip) return;
      const dragItem = rangeItems.find(
        (it) => it.kind === 'event' && it.masterId === payload.id
      );
      const isRecurring =
        payload.isRecurring ??
        Boolean(dragItem && (dragItem.rrule || dragItem.isRecurringInstance));
      if (
        isRecurring &&
        !window.confirm('重复日程：修改会作用于整个系列，继续？')
      ) {
        return;
      }
      await runAction(
        'event.move',
        {
          id: payload.id,
          startDate: dropDates.startDate,
          endDate: dropDates.endDate,
          ...(targetHour !== undefined ? { startTime, endTime, allDay: false } : {}),
        },
        {
          baseVersion: payload.version,
          toastMessage: `日程已调整至 ${dropDates.startDate}${targetHour !== undefined ? ` ${startTime}` : ''}`,
        }
      );
      await fetchRange();
    }
  };

  const handleDropOnAllDay = async (e: React.DragEvent, targetDate: string) => {
    e.preventDefault();
    const payload = parseDragPayload(e);
    endDragCleanup();
    if (!payload) return;

    if (payload.kind === 'pool_task' || payload.kind === 'task_block') {
      if (payload.kind === 'task_block' && payload.origDate === targetDate && !payload.origStart) {
        return;
      }
      await runAction(
        'task.schedule_block',
        {
          id: payload.id,
          scheduledDate: targetDate,
          scheduledStart: '',
          scheduledEnd: '',
        },
        {
          baseVersion: payload.version,
          toastMessage: `已排期至 ${targetDate} 全天`,
        }
      );
      await fetchRange();
    } else if (payload.kind === 'event') {
      const dropDates = resolveEventDropDates(payload, targetDate, { targetAllDay: true });
      if (dropDates.skip) return;
      const dragItem = rangeItems.find(
        (it) => it.kind === 'event' && it.masterId === payload.id
      );
      const isRecurring =
        payload.isRecurring ??
        Boolean(dragItem && (dragItem.rrule || dragItem.isRecurringInstance));
      if (
        isRecurring &&
        !window.confirm('重复日程：修改会作用于整个系列，继续？')
      ) {
        return;
      }
      const preserveTimedSpan = payload.allDaySource === false && isCrossDayEventPayload(payload);
      if (preserveTimedSpan) {
        // Week all-day row also shows timed multi-day events anchored here; date moves must keep
        // their all_day=false state and original start/end times instead of converting to all-day.
        await runAction(
          'event.move',
          {
            id: payload.id,
            startDate: dropDates.startDate,
            endDate: dropDates.endDate,
          },
          {
            baseVersion: payload.version,
            toastMessage: `日程已调整至 ${dropDates.startDate}`,
          }
        );
      } else {
        await runAction(
          'event.update',
          {
            id: payload.id,
            startDate: dropDates.startDate,
            endDate: dropDates.endDate,
            allDay: true,
            startTime: '',
            endTime: '',
          },
          {
            baseVersion: payload.version,
            toastMessage: `日程已调整为 ${dropDates.startDate} 全天`,
          }
        );
      }
      await fetchRange();
    }
  };

  const handleTogglePool = () => {
    const next = !poolOpen;
    if (
      next &&
      typeof window !== 'undefined' &&
      window.innerWidth <= 1360 &&
      window.innerWidth >= 1001 &&
      assistantOpen
    ) {
      setAssistantOpen(false);
    }
    setPoolOpen(next);
  };

  const openScheduleTaskModal = (task: TaskItem) => {
    setScheduleTaskModal({
      task,
      date: anchorYmd,
      start: '10:00',
      end: '11:00',
      allDay: false,
    });
  };

  const toggleTaskBlockDone = async (e: React.MouseEvent, item: CalendarItem) => {
    e.stopPropagation();
    if (!canToggleCalendarTaskDone(item)) return;
    const taskRow = taskById.get(item.masterId);
    await runAction(
      'task.toggle_done',
      { id: item.masterId },
      { baseVersion: taskRow?.version ?? item.version, toastMessage: '已更新任务完成状态' }
    );
    await fetchRange();
  };

  // Integrated scheduled task block edit modal (Month / Week / Day views)
  const closeTaskBlockModal = () => {
    setTaskBlockModal(null);
    setTaskBlockDraft(null);
    setFocusedEntity(null);
  };

  const openTaskBlockModal = (item: CalendarItem) => {
    const task = taskById.get(item.masterId) ?? null;
    const startTime = item.startTime || '09:00';
    const endTime = item.endTime || addMinutesToTime(startTime, 60);
    setTaskBlockModal({ item, task });
    setFocusedEntity({ type: 'task', id: item.masterId });
    setTaskBlockDraft({
      done: (task?.status ?? item.status) === 'done',
      allDay: item.allDay || !item.startTime,
      scheduledDate: item.startDate,
      scheduledStart: startTime,
      scheduledEnd: endTime,
      title: task?.title ?? item.title,
      priority: task?.priority ?? item.priority ?? '中',
      projectId: task?.project_id ?? item.projectId ?? '',
      dueDate: task?.due_date ?? '',
      followUpDate: task?.follow_up_date ?? '',
      waitingFor: task?.waiting_for ?? '',
      note: task?.note ?? item.note ?? '',
      status: task?.status ?? item.status ?? 'todo',
    });
  };

  const openItem = (item: CalendarItem) => {
    if (item.kind === 'task_block') {
      openTaskBlockModal(item);
      return;
    }
    setEditingItem(item);
    setFocusedEntity({ type: 'event', id: item.masterId });
  };

  const handleSmartSchedule = async () => {
    if (smartScheduleBusy) return;
    setSmartScheduleBusy(true);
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
      }>('/api/ai/smart-schedule', { method: 'POST', body: { from: anchorYmd, days: 5 } });
      await refreshSlice('inbox');
      setAssistantOpen(true);
      setAssistantFocusRound({
        roundId:
          (res.createdCount ?? 0) > 0
            ? res.roundId ?? null
            : res.existingRoundId ?? res.roundId ?? null,
        via: 'smart_schedule',
        ids: (res.suggestions ?? [])
          .map((s) => s.id)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
        notice: res.summaryZh,
        nonce: Date.now(),
      });
      showToast(res.summaryZh || '智能排期建议已生成');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '智能排期失败', 'error');
    } finally {
      setSmartScheduleBusy(false);
    }
  };

  const handleSaveTaskBlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskBlockModal || !taskBlockDraft) return;
    const d = taskBlockDraft;
    if (!d.title.trim()) return;
    const baseStatus = taskBlockModal.task?.status ?? taskBlockModal.item.status ?? 'todo';
    const nextStatus = d.done ? 'done' : baseStatus === 'done' ? 'todo' : baseStatus;
    await runAction(
      'task.update',
      {
        id: taskBlockModal.item.masterId,
        title: d.title.trim(),
        status: nextStatus,
        priority: d.priority,
        projectId: d.projectId || null,
        dueDate: d.dueDate,
        followUpDate: d.followUpDate,
        waitingFor: d.waitingFor.trim(),
        note: d.note,
        scheduledDate: d.scheduledDate,
        scheduledStart: d.allDay ? '' : d.scheduledStart,
        scheduledEnd: d.allDay ? '' : d.scheduledEnd,
      },
      {
        baseVersion: taskBlockModal.task?.version ?? taskBlockModal.item.version,
        toastMessage: '已保存任务与排期修改',
      }
    );
    closeTaskBlockModal();
    await fetchRange();
  };

  const handleUnscheduleTaskBlock = async () => {
    if (!taskBlockModal) return;
    await runAction(
      'task.schedule_block',
      {
        id: taskBlockModal.item.masterId,
        scheduledDate: '',
        scheduledStart: '',
        scheduledEnd: '',
      },
      {
        baseVersion: taskBlockModal.task?.version ?? taskBlockModal.item.version,
        toastMessage: '已移回待排期任务池',
      }
    );
    closeTaskBlockModal();
    await fetchRange();
  };

  const handleAskAssistantRescheduleTaskBlock = () => {
    if (!taskBlockModal || !taskBlockDraft) return;
    const d = taskBlockDraft;
    const isAllDay = d.allDay || (!d.scheduledStart && !d.scheduledEnd);
    const currentSlotText = isAllDay
      ? `${d.scheduledDate} 全天`
      : `${d.scheduledDate} ${d.scheduledStart}–${d.scheduledEnd}`;
    const conflictTitle = isAllDay
      ? ''
      : resolveTimeConflictTitle(
          rangeItems,
          taskBlockModal.item.masterId,
          d.scheduledDate,
          d.scheduledStart,
          d.scheduledEnd
        );
    setAssistantOpen(true);
    setAssistantAutoSend(
      `请帮我重新安排已排期任务「${d.title}」的日历时间块：当前排在 ${currentSlotText}${
        conflictTitle ? `，与「${conflictTitle}」时间重叠` : ''
      }。请避开已有日程、午休和工作时间之外的时段，给出更合理的排期并更新该任务。`
    );
    closeTaskBlockModal();
  };

  const handleConfirmScheduleTask = async () => {
    if (!scheduleTaskModal) return;
    const isAllDay = scheduleTaskModal.allDay;
    const start = isAllDay ? '' : scheduleTaskModal.start;
    const end = isAllDay ? '' : scheduleTaskModal.end;
    await runAction(
      'task.schedule_block',
      {
        id: scheduleTaskModal.task.id,
        scheduledDate: scheduleTaskModal.date,
        scheduledStart: start,
        scheduledEnd: end,
      },
      {
        baseVersion: scheduleTaskModal.task.version,
        toastMessage: isAllDay
          ? `已排期至 ${scheduleTaskModal.date} 全天`
          : `已排期至 ${scheduleTaskModal.date} ${start}`,
      }
    );
    setAnchorYmd(scheduleTaskModal.date);
    setScheduleTaskModal(null);
    await fetchRange();
  };

  const handleUnscheduleOverflowTaskBlock = async (item: CalendarItem) => {
    const latestTask = taskById.get(item.masterId);
    await runAction(
      'task.schedule_block',
      {
        id: item.masterId,
        scheduledDate: '',
        scheduledStart: '',
        scheduledEnd: '',
      },
      {
        baseVersion: latestTask?.version ?? item.version,
        toastMessage: '已移回待排期任务池',
      }
    );
    setOverflowModal((prev) => {
      if (!prev) return prev;
      const remaining = prev.items.filter((x) => x.id !== item.id);
      return remaining.length > 0 ? { ...prev, items: remaining } : null;
    });
    await fetchRange();
  };

  const startResize = (
    e: React.PointerEvent<HTMLDivElement>,
    item: CalendarItem,
    pos: PositionedTimelineItem,
    edge: 'top' | 'bottom'
  ) => {
    if (item.readOnly) return;
    e.stopPropagation();
    e.preventDefault();
    const col = e.currentTarget.closest('.cal-day-column') as HTMLElement | null;
    if (!col) return;
    const colRect = col.getBoundingClientRect();
    const slotHeight = colRect.height > 0 ? colRect.height / 96 : 14;
    if (!slotHeight || !Number.isFinite(slotHeight)) return;

    const initial: ResizeState = {
      itemId: item.id,
      item,
      edge,
      startClientY: e.clientY,
      slotHeight,
      origStartSlot: pos.startSlot,
      origSpanSlots: pos.spanSlots,
      previewStartSlot: pos.startSlot,
      previewSpanSlots: pos.spanSlots,
      moved: false,
    };
    resizeStateRef.current = initial;
    setResizeState(initial);

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };

    const onMove = (ev: PointerEvent) => {
      const cur = resizeStateRef.current;
      if (!cur) return;
      const deltaSlots = Math.round((ev.clientY - cur.startClientY) / cur.slotHeight);
      let previewStartSlot = cur.origStartSlot;
      let previewSpanSlots = cur.origSpanSlots;
      if (cur.edge === 'bottom') {
        previewSpanSlots = Math.max(
          1,
          Math.min(96 - cur.origStartSlot, cur.origSpanSlots + deltaSlots)
        );
      } else {
        const endSlot = cur.origStartSlot + cur.origSpanSlots;
        previewStartSlot = Math.max(0, Math.min(endSlot - 1, cur.origStartSlot + deltaSlots));
        previewSpanSlots = endSlot - previewStartSlot;
      }
      const moved =
        cur.moved ||
        Math.abs(ev.clientY - cur.startClientY) >= 4 ||
        previewStartSlot !== cur.origStartSlot ||
        previewSpanSlots !== cur.origSpanSlots;
      const next: ResizeState = {
        ...cur,
        previewStartSlot,
        previewSpanSlots,
        moved,
      };
      resizeStateRef.current = next;
      setResizeState(next);
    };

    const onCancel = () => {
      cleanup();
      resizeStateRef.current = null;
      setResizeState(null);
    };

    const onUp = () => {
      cleanup();
      const final = resizeStateRef.current;
      resizeStateRef.current = null;
      setResizeState(null);
      if (!final) return;
      if (final.moved) {
        suppressClickUntilRef.current = Date.now() + 250;
      }
      void (async () => {
        if (
          final.previewStartSlot === final.origStartSlot &&
          final.previewSpanSlots === final.origSpanSlots
        ) {
          return;
        }
        const nextStart = slotToTime(final.previewStartSlot);
        const endSlot = final.previewStartSlot + final.previewSpanSlots;
        const nextEnd = endSlot >= 96 ? '23:59' : slotToTime(endSlot);
        if (
          final.item.kind === 'event' &&
          (final.item.isRecurringInstance || final.item.rrule)
        ) {
          if (
            !window.confirm('重复日程：修改会作用于整个系列，继续？')
          ) {
            return;
          }
        }
        const conflictTitle = resolveSlotConflictTitle(
          rangeItems,
          final.item.masterId,
          final.item.startDate,
          final.previewStartSlot,
          endSlot
        );
        if (final.item.kind === 'task_block') {
          await runAction(
            'task.schedule_block',
            {
              id: final.item.masterId,
              scheduledDate: final.item.startDate,
              scheduledStart: nextStart,
              scheduledEnd: nextEnd,
            },
            {
              baseVersion: final.item.version,
              toastMessage: conflictTitle
                ? `已调整至 ${nextStart}–${nextEnd}（与「${conflictTitle}」重叠）`
                : `已调整任务时段为 ${nextStart}–${nextEnd}`,
            }
          );
        } else {
          await runAction(
            'event.update',
            {
              id: final.item.masterId,
              startTime: nextStart,
              endTime: nextEnd,
            },
            {
              baseVersion: final.item.version,
              toastMessage: conflictTitle
                ? `已调整至 ${nextStart}–${nextEnd}（与「${conflictTitle}」重叠）`
                : `已调整日程时段为 ${nextStart}–${nextEnd}`,
            }
          );
        }
        await fetchRange();
      })();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  const visibleDaysForTimeline = useMemo(() => {
    if (viewMode === 'week') return weekData.days;
    const d = new Date(`${anchorYmd}T00:00:00Z`);
    const jsDay = d.getUTCDay();
    const label = WEEKDAY_HEADERS[jsDay === 0 ? 6 : jsDay - 1]!;
    return [
      {
        ymd: anchorYmd,
        weekdayLabel: label,
        dayNum: Number(anchorYmd.slice(8, 10)),
        isToday: anchorYmd === today,
      },
    ];
  }, [viewMode, weekData.days, anchorYmd, today]);

  const handleSelectDay = (ymd: string) => {
    setAnchorYmd(ymd);
    setViewMode('day');
  };

  return (
    <div className={`cal-workspace${poolOpen && isWideViewport ? '' : ' pool-collapsed'}`}>
      <CalendarHeader
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        periodTitle={periodTitle}
        loadingRange={loadingRange}
        onNavigatePeriod={navigatePeriod}
        poolOpen={poolOpen}
        unscheduledCount={unscheduledTasks.length}
        onTogglePool={handleTogglePool}
        smartScheduleBusy={smartScheduleBusy}
        onSmartSchedule={() => void handleSmartSchedule()}
        onNewEvent={() => openQuickCreateModal(anchorYmd, 10)}
      />

      <div className={`cal-body-grid${poolOpen && isWideViewport ? ' has-pool' : ''}`}>
        <div className="cal-main">
          {/* --- MONTH VIEW (7-column CSS Grid with static col-span-1..7 multi-day bars) --- */}
        {viewMode === 'month' ? (
          <CalendarMonthGrid
            monthGrid={monthGrid}
            rangeItems={rangeItems}
            holidayOverrides={holidayOverrides}
            dropTargetKey={dropTargetKey}
            highlightedId={highlightedId}
            onSetDropTargetKey={setDropTargetKey}
            onDropOnDate={(e, targetDate, targetHour) =>
              void handleDropOnTarget(e, targetDate, targetHour)
            }
            onOpenItem={openItem}
            onQuickCreate={openQuickCreateModal}
            onToggleTaskBlockDone={(e, item) => void toggleTaskBlockDone(e, item)}
            onSelectDay={handleSelectDay}
            startDrag={startDrag}
            endDragCleanup={endDragCleanup}
          />
        ) : (
          /* --- WEEK & DAY VIEW (96-slot 15-min CSS Grid, ZERO inline styles) --- */
          <section
            className="cal-time-shell"
            aria-label={viewMode === 'week' ? '周视图时间轴' : '日视图时间轴'}
          >
            <div ref={timeScrollRef} className="cal-time-scroll">
              <div className="cal-time-sticky-header">
                <div className={`cal-time-head ${viewMode === 'week' ? 'is-week' : 'is-day'}`}>
                  <div className="cal-allday-label">时段</div>
                  {visibleDaysForTimeline.map((d) => {
                    const dayBadge = getDayBadge(d.ymd, holidayOverrides);
                    return (
                      <div
                        key={d.ymd}
                        className={`cal-time-day-col-head tabular-nums${d.isToday ? ' is-today' : ''}`}
                        onClick={() => {
                          setAnchorYmd(d.ymd);
                          if (viewMode === 'week') setViewMode('day');
                        }}
                      >
                        <div>{d.weekdayLabel}</div>
                        <strong>{d.ymd.slice(5)}</strong>
                        {dayBadge ? (
                          <span
                            className={`cal-day-badge ${
                              dayBadge.kind === 'holiday' ? 'is-holiday' : 'is-workday'
                            }`}
                            title={dayBadge.name}
                            data-day-badge={dayBadge.label}
                          >
                            {dayBadge.label}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                {/* All-day & multi-day bar */}
                <div className={`cal-allday-row ${viewMode === 'week' ? 'is-week' : 'is-day'}`}>
                  <div className="cal-allday-label">全天</div>
                  {visibleDaysForTimeline.map((d) => {
                    const allDayItems = rangeItems.filter(
                      (it) =>
                        it.kind === 'event' &&
                        it.startDate <= d.ymd &&
                        it.endDate >= d.ymd &&
                        (it.allDay || !it.startTime || it.startDate < it.endDate)
                    );
                    const dropKey = `allday:${d.ymd}`;
                    return (
                      <div
                        key={d.ymd}
                        className={`cal-allday-cell${dropTargetKey === dropKey ? ' is-drop-over' : ''}`}
                        data-allday-drop={d.ymd}
                        onDragOver={(e) => {
                          if (!isInternalCalendarDragTypes(e.dataTransfer?.types) && !draggingCalendarItem) {
                            if (dropTargetKey?.startsWith('allday:')) setDropTargetKey(null);
                            return;
                          }
                          e.preventDefault();
                          if (dropTargetKey !== dropKey) setDropTargetKey(dropKey);
                        }}
                        onDragLeave={() => {
                          if (dropTargetKey === dropKey) setDropTargetKey(null);
                        }}
                        onDrop={(e) => void handleDropOnAllDay(e, d.ymd)}
                      >
                        {allDayItems.map((it) => {
                          const canDrag = canDragCalendarItem(it);
                          return (
                            <div
                              key={`${it.id}-${d.ymd}`}
                              data-entity-id={it.masterId}
                              data-readonly={it.readOnly ? 'true' : undefined}
                              data-quote-boundary="true"
                              draggable={canDrag}
                              onMouseDownCapture={(e) => handleQuoteDraggableMouseDown(e, canDrag)}
                              onDragStart={(e) => {
                                if (!canDrag) return;
                                startDrag(e, {
                                  kind: 'event',
                                  id: it.masterId,
                                  version: it.version,
                                  durationMinutes: calendarEventDurationMinutes(
                                    it.startTime,
                                    it.endTime,
                                    60
                                  ),
                                  origDate: it.startDate,
                                  origEndDate: it.endDate || it.startDate,
                                  origStart: it.startTime || '',
                                  origEnd: it.endTime || '',
                                  grabDate: d.ymd,
                                  allDaySource: it.allDay || !it.startTime,
                                  isRecurring: Boolean(it.rrule || it.isRecurringInstance),
                                });
                              }}
                              onDragEnd={endDragCleanup}
                              className={`cal-month-pill ${eventAccentClass(it)}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (isSelectionDragClick()) return;
                                openItem(it);
                              }}
                            >
                              <span
                                className="cal-month-pill-title select-text"
                                {...quoteBodyAttrs({ entityType: it.kind === 'task_block' ? 'task' : 'event', entityId: it.masterId, projectId: it.projectId ?? null, field: 'title', version: it.version })}
                              >
                                {it.title}
                              </span>
                              {canDrag ? (
                                <span
                                  className="cal-drag-handle"
                                  data-drag-handle="calendar-item"
                                  aria-label="拖动调整日程"
                                  title="拖动调整日程"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <GripIcon size={12} />
                                </span>
                              ) : null}
                              {it.readOnly ? <LockIcon /> : null}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* 96-row scrollable timeline */}
              <div
                className={`cal-time-body ${viewMode === 'week' ? 'is-week' : 'is-day'}${
                  isDraggingBody ? ' is-dragging-cal-item' : ''
                }`}
              >
                <div className="cal-hours-gutter">
                  {HOURS_24.map((h) => (
                    <div key={h} className="cal-hour-label tabular-nums">
                      {String(h).padStart(2, '0')}:00
                    </div>
                  ))}
                </div>

                {visibleDaysForTimeline.map((d, dayIdx) => {
                  const dayTimelineItems = rangeItems.filter(
                    (it) =>
                      it.startDate === d.ymd &&
                      ((!it.allDay && Boolean(it.startTime)) ||
                        (it.kind === 'task_block' && it.allDay))
                  );
                  const layout = layoutDayTimedItems(dayTimelineItems, {
                    maxVisibleLanes: viewMode === 'week' ? 2 : 4,
                    maxAllDayTaskLanes: 1,
                  });
                  const visibleAllDayTasks = layout.visible
                    .filter((entry) => entry.isAllDayTask)
                    .map((entry) => entry.item);
                  const isWorkday = isChinaWorkday(d.ymd, holidayOverrides);

                  return (
                    <div
                      key={d.ymd}
                      className={`cal-day-column${
                        layout.overflowAllDayTasks.length > 0 ? ' has-allday-overflow' : ''
                      }`}
                      data-col-date={d.ymd}
                      onDragOver={(e) => handleDayColumnDragOver(e, d.ymd)}
                      onDragLeave={(e) => handleDayColumnDragLeave(e, d.ymd)}
                      onDrop={(e) => void handleDayColumnDrop(e, d.ymd)}
                    >
                      {layout.overflowAllDayTasks.length > 0 ? (
                        <button
                          type="button"
                          className="cal-allday-overflow-btn tabular-nums"
                          data-allday-overflow-btn="true"
                          aria-label={`查看 ${d.ymd} 全部全天任务`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOverflowModal({
                              date: d.ymd,
                              title: `${Number(d.ymd.slice(5, 7))}月${Number(d.ymd.slice(8, 10))}日 · 全天任务`,
                              items: [...visibleAllDayTasks, ...layout.overflowAllDayTasks],
                            });
                          }}
                        >
                          +{layout.overflowAllDayTasks.length} 全天
                        </button>
                      ) : null}
                      {HOURS_24.map((h) => {
                        const isOffHour = !isWorkday || !isHourWorking(h, workSchedule);
                        return (
                          <div
                            key={h}
                            data-drop-date={d.ymd}
                            data-drop-hour={h}
                            className={`cal-hour-dropzone slot-start-${h * 4} slot-span-4${
                              isOffHour ? ' is-off-hour' : ''
                            }`}
                            onClick={() => openQuickCreateModal(d.ymd, h)}
                          />
                        );
                      })}

                      {lunchRange && isWorkday ? (
                        <div
                          className={`cal-lunch-band slot-start-${lunchRange.startSlot} slot-span-${lunchRange.spanSlots}`}
                          aria-hidden="true"
                        >
                          {dayIdx === 0 ? <span className="cal-lunch-label">午休</span> : null}
                        </div>
                      ) : null}

                      <div className="cal-events-overlay">
                        {dropPreview && dropPreview.date === d.ymd ? (
                          <div
                            className={`cal-drop-preview-bar slot-start-${dropPreview.startSlot} slot-span-${dropPreview.spanSlots}`}
                            data-drop-preview="true"
                            aria-hidden="true"
                          />
                        ) : null}
                        {layout.visible.map((pos) => {
                          const it = pos.item;
                          const isDone = it.kind === 'task_block' && it.status === 'done';
                          const timeRangeLabel = it.startTime
                            ? `${it.startTime}${it.endTime ? `–${it.endTime}` : ''}`
                            : pos.isAllDayTask || it.kind === 'task_block'
                              ? '全天任务'
                              : '全天';
                          const flipUp = !pos.isAllDayTask && pos.endSlot >= 68;
                          const isResizing = resizeState?.itemId === it.id;
                          const resizeEdge =
                            isResizing && resizeState ? resizeState.edge : null;
                          const activeStartSlot =
                            isResizing && resizeState
                              ? resizeState.previewStartSlot
                              : pos.startSlot;
                          const activeSpanSlots =
                            isResizing && resizeState
                              ? resizeState.previewSpanSlots
                              : pos.spanSlots;
                          const displayTimeRangeLabel =
                            isResizing && resizeState
                              ? `${slotToTime(resizeState.previewStartSlot)}–${slotToTime(
                                  resizeState.previewStartSlot + resizeState.previewSpanSlots
                                )}`
                              : timeRangeLabel;
                          const taskRow =
                            it.kind === 'task_block' ? taskById.get(it.masterId) : undefined;
                          const taskPriority =
                            it.kind === 'task_block' ? it.priority ?? taskRow?.priority ?? '中' : '';
                          const projectId =
                            it.projectId ??
                            (it.kind === 'task_block' ? taskRow?.project_id ?? null : null);
                          const projectName = projectId
                            ? projectMap.get(projectId)?.name ?? ''
                            : '';
                          const durationLabel = pos.isAllDayTask
                            ? ''
                            : formatDurationLabel(pos.spanSlots * 15);
                          const eventCategoryLabel =
                            it.kind === 'event' ? EVENT_CATEGORY_ZH[it.category] ?? it.category : '';
                          const noteText = (it.note || '').trim();
                          const noteSnippet =
                            noteText.length > 80 ? `${noteText.slice(0, 80)}…` : noteText;
                          const canDrag = canDragCalendarItem(it);
                          return (
                            <div
                              key={it.id}
                              data-entity-id={it.masterId}
                              data-readonly={it.readOnly ? 'true' : undefined}
                              data-allday-task={pos.isAllDayTask ? 'true' : undefined}
                              data-quote-boundary="true"
                              draggable={canDrag && !isResizing}
                              onMouseDownCapture={(e) => handleQuoteDraggableMouseDown(e, canDrag && !isResizing)}
                              tabIndex={0}
                              onDragStart={(e) => {
                                if (!canDrag || isResizing) {
                                  if (isResizing) e.preventDefault();
                                  return;
                                }
                                startDrag(e, {
                                  kind: it.kind === 'task_block' ? 'task_block' : 'event',
                                  id: it.masterId,
                                  version: it.version,
                                  durationMinutes: pos.isAllDayTask
                                    ? 60
                                    : calendarEventDurationMinutes(
                                        it.startTime,
                                        it.endTime,
                                        pos.spanSlots * 15
                                      ),
                                  origDate: it.startDate,
                                  origEndDate: it.endDate || it.startDate,
                                  origStart: it.startTime || '',
                                  origEnd: it.endTime || '',
                                  grabDate: it.startDate,
                                  allDaySource: false,
                                  isRecurring:
                                    it.kind === 'event' &&
                                    Boolean(it.rrule || it.isRecurringInstance),
                                });
                              }}
                              onDragEnd={endDragCleanup}
                              onKeyDown={(e) => {
                                if (e.key !== 'Enter' && e.key !== ' ') return;
                                if ((e.target as HTMLElement).closest('button')) return;
                                e.preventDefault();
                                openItem(it);
                              }}
                              className={`cal-time-block ${eventAccentClass(it)} slot-start-${activeStartSlot} slot-span-${activeSpanSlots} lane-${pos.lane}-of-${pos.laneCount}${
                                pos.laneCount >= 2 ? ' is-narrow-lane' : ''
                              }${pos.isAllDayTask ? ' is-allday-task' : ''}${
                                flipUp ? ' is-flip-up' : ''
                              }${isDone ? ' is-done' : ''}${
                                highlightedId === it.masterId ? ' pulse-highlight' : ''
                              }${
                                isResizing
                                  ? ` is-resizing${resizeEdge ? ` is-resizing-${resizeEdge}` : ''}`
                                  : ''
                              }`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (Date.now() < suppressClickUntilRef.current) return;
                                if (isSelectionDragClick()) return;
                                openItem(it);
                              }}
                            >
                              <div className="cal-time-block-content">
                                <div className="cal-time-block-head">
                                  {it.kind === 'task_block' ? (
                                    <button
                                      type="button"
                                      className={`cal-mini-check${isDone ? ' checked' : ''}`}
                                      aria-label={`勾选任务 ${it.title}`}
                                      disabled={!canToggleCalendarTaskDone(it)}
                                      onClick={(e) => void toggleTaskBlockDone(e, it)}
                                    >
                                      {isDone ? '✓' : ''}
                                    </button>
                                  ) : null}
                                  <span
                                    className="cal-time-block-title select-text"
                                    {...quoteBodyAttrs({ entityType: it.kind === 'task_block' ? 'task' : 'event', entityId: it.masterId, projectId: projectId ?? null, field: 'title', version: it.version })}
                                  >
                                    {it.title}
                                  </span>
                                  {canDrag ? (
                                    <span
                                      className="cal-drag-handle"
                                      data-drag-handle="calendar-item"
                                      aria-label="拖动调整日程"
                                      title="拖动调整日程"
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      <GripIcon size={12} />
                                    </span>
                                  ) : null}
                                  {it.readOnly ? <LockIcon /> : null}
                                </div>
                                <div className="cal-time-block-meta tabular-nums">
                                  {displayTimeRangeLabel}
                                </div>
                              </div>
                              <div className="cal-block-hover-card" role="tooltip">
                                <div className="cal-hover-title">{it.title}</div>
                                <div className="cal-hover-meta tabular-nums">
                                  {timeRangeLabel}
                                  {durationLabel ? ` · ${durationLabel}` : ''}
                                </div>
                                {projectName ? (
                                  <div className="cal-hover-project">{projectName}</div>
                                ) : null}
                                <div className="cal-hover-badges">
                                  {it.kind === 'task_block' ? (
                                    <span
                                      className={`cal-hover-badge cal-hover-priority is-${
                                        taskPriority === '高'
                                          ? 'high'
                                          : taskPriority === '低'
                                            ? 'low'
                                            : 'mid'
                                      }`}
                                      aria-label={`优先级 ${taskPriority}`}
                                    >
                                      {taskPriority}
                                    </span>
                                  ) : (
                                    <>
                                      {eventCategoryLabel ? (
                                        <span className="cal-hover-badge cal-hover-category">
                                          {eventCategoryLabel}
                                        </span>
                                      ) : null}
                                      {it.location ? (
                                        <span className="cal-hover-badge cal-hover-loc">
                                          {it.location}
                                        </span>
                                      ) : null}
                                    </>
                                  )}
                                </div>
                                {noteSnippet ? (
                                  <div className="cal-hover-note">{noteSnippet}</div>
                                ) : null}
                                <div className="cal-hover-source">{itemSourceLabel(it)}</div>
                              </div>
                              {canDrag && !pos.isAllDayTask ? (
                                <>
                                  <div
                                    className="cal-resize-handle is-top"
                                    data-resize-handle="top"
                                    aria-label="拖拽调整开始时间"
                                    onPointerDown={(e) => startResize(e, it, pos, 'top')}
                                    onClick={(e) => e.stopPropagation()}
                                  />
                                  <div
                                    className="cal-resize-handle is-bottom"
                                    data-resize-handle="bottom"
                                    aria-label="拖拽调整结束时间"
                                    onPointerDown={(e) => startResize(e, it, pos, 'bottom')}
                                    onClick={(e) => e.stopPropagation()}
                                  />
                                </>
                              ) : null}
                            </div>
                          );
                        })}
                        {layout.overflowClusters.map((cluster) => (
                          <button
                            key={cluster.id}
                            type="button"
                            className={`cal-overflow-badge tabular-nums slot-start-${cluster.startSlot}`}
                            data-overflow-cluster-btn="true"
                            aria-label={`查看 ${d.ymd} ${slotToTime(cluster.startSlot)}–${slotToTime(cluster.endSlot)} 并发事项（${cluster.overflowCount} 项）`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOverflowModal({
                                date: d.ymd,
                                title: `${Number(d.ymd.slice(5, 7))}月${Number(d.ymd.slice(8, 10))}日 · ${slotToTime(cluster.startSlot)}–${slotToTime(cluster.endSlot)} 并发事项`,
                                items: cluster.allItems,
                              });
                            }}
                          >
                            +{cluster.overflowCount}
                          </button>
                        ))}
                      </div>

                      {d.isToday ? (
                        <div className="cal-now-overlay" aria-hidden="true">
                          <div className={`cal-now-line slot-start-${nowSlot}`}>
                            <span className="cal-now-dot" />
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        )}
        </div>

        {/* Right Unscheduled Task Pool (docked column >= 1600px) */}
        {isWideViewport ? (
          <CalendarPoolDrawer
            open={poolOpen}
            isWideViewport={isWideViewport}
            unscheduledTasks={unscheduledTasks}
            projectMap={projectMap}
            onClose={() => setPoolOpen(false)}
            startDrag={startDrag}
            endDragCleanup={endDragCleanup}
            onScheduleTask={openScheduleTaskModal}
          />
        ) : null}
      </div>

      {/* Right Unscheduled Task Pool (floating right drawer <= 1599.98px) */}
      {!isWideViewport ? (
        <CalendarPoolDrawer
          open={poolOpen}
          isWideViewport={isWideViewport}
          unscheduledTasks={unscheduledTasks}
          projectMap={projectMap}
          onClose={() => setPoolOpen(false)}
          startDrag={startDrag}
          endDragCleanup={endDragCleanup}
          onScheduleTask={openScheduleTaskModal}
        />
      ) : null}

      <CalendarModals
        createDraft={createDraft}
        setCreateDraft={setCreateDraft}
        createParsed={createParsed}
        createConflicts={createConflicts}
        markManualTimeOverride={markManualTimeOverride}
        handleCreateEvent={handleCreateEvent}
        handleAskAssistantToParse={handleAskAssistantToParse}
        scheduleTaskModal={scheduleTaskModal}
        setScheduleTaskModal={setScheduleTaskModal}
        handleConfirmScheduleTask={handleConfirmScheduleTask}
        taskBlockModal={taskBlockModal}
        taskBlockDraft={taskBlockDraft}
        setTaskBlockDraft={setTaskBlockDraft}
        taskBlockDurationMinutes={taskBlockDurationMinutes}
        taskBlockConflictTitle={taskBlockConflictTitle}
        projects={projects}
        closeTaskBlockModal={closeTaskBlockModal}
        handleSaveTaskBlock={handleSaveTaskBlock}
        handleUnscheduleTaskBlock={handleUnscheduleTaskBlock}
        handleAskAssistantRescheduleTaskBlock={handleAskAssistantRescheduleTaskBlock}
        overflowModal={overflowModal}
        setOverflowModal={setOverflowModal}
        rangeItems={rangeItems}
        taskById={taskById}
        toggleTaskBlockDone={toggleTaskBlockDone}
        openTaskBlockModal={openTaskBlockModal}
        openItem={openItem}
        handleUnscheduleOverflowTaskBlock={handleUnscheduleOverflowTaskBlock}
        editingItem={editingItem}
        eventEditMode={eventEditMode}
        editEventDraft={editEventDraft}
        setEventEditMode={setEventEditMode}
        setEditEventDraft={setEditEventDraft}
        closeDetailModal={closeDetailModal}
        startEditEvent={startEditEvent}
        saveEditedEvent={saveEditedEvent}
        handleDeleteEvent={handleDeleteEvent}
        handleUnscheduleTaskFromDetail={handleUnscheduleTaskFromDetail}
      />
    </div>
  );
}
