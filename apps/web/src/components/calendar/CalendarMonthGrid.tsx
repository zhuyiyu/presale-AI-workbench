import React from 'react';
import { getDayBadge, type HolidayOverrides } from '@workbench/shared';
import {
  canDragCalendarItem,
  canToggleCalendarTaskDone,
  eventAccentClass,
  isInternalCalendarDragTypes,
  multiDaySpanForWeek,
  timeToMinutes,
  type MonthDayCell,
} from '../../lib/calendar-grid';
import type { CalendarItem } from '../../lib/types';
import { quoteBodyAttrs } from '../../lib/selection-quote';
import { GripIcon } from '../Icons';
import {
  LockIcon,
  WEEKDAY_HEADERS,
  handleQuoteDraggableMouseDown,
  useCalendarQuoteSelectionGuard,
  type CalendarDragPayload,
} from './CalendarModals';

export interface CalendarMonthGridProps {
  monthGrid: { from: string; to: string; weeks: MonthDayCell[][] };
  rangeItems: CalendarItem[];
  holidayOverrides: HolidayOverrides;
  dropTargetKey: string | null;
  highlightedId: string | null;
  onSetDropTargetKey: (key: string | null) => void;
  onDropOnDate: (e: React.DragEvent, targetDate: string, targetHour?: number) => void;
  onOpenItem: (item: CalendarItem) => void;
  onQuickCreate: (date: string, hour?: number) => void;
  onToggleTaskBlockDone: (e: React.MouseEvent, item: CalendarItem) => void;
  onSelectDay: (ymd: string) => void;
  startDrag: (e: React.DragEvent, payload: CalendarDragPayload) => void;
  endDragCleanup: () => void;
}

export function CalendarMonthGrid({
  monthGrid,
  rangeItems,
  holidayOverrides,
  dropTargetKey,
  highlightedId,
  onSetDropTargetKey,
  onDropOnDate,
  onOpenItem,
  onQuickCreate,
  onToggleTaskBlockDone,
  onSelectDay,
  startDrag,
  endDragCleanup,
}: CalendarMonthGridProps) {
  const isSelectionDragClick = useCalendarQuoteSelectionGuard();
  return (
    <section className="cal-month-shell" aria-label="月视图日历">
      <div className="cal-weekdays-row">
        {WEEKDAY_HEADERS.map((wd) => (
          <div key={wd} className="cal-weekday-cell">
            {wd}
          </div>
        ))}
      </div>

      {monthGrid.weeks.map((weekRow, wIdx) => {
        const weekStart = weekRow[0]!.ymd;
        const weekEnd = weekRow[6]!.ymd;
        const multiDayEvents = rangeItems.filter(
          (it) =>
            it.startDate < it.endDate &&
            it.startDate <= weekEnd &&
            it.endDate >= weekStart
        );

        return (
          <div key={wIdx} className="cal-month-week">
            {multiDayEvents.length > 0 ? (
              <div className="cal-multiday-band">
                {multiDayEvents.slice(0, 3).map((ev) => {
                  const span = multiDaySpanForWeek(ev, weekStart, weekEnd);
                  if (!span) return null;
                  const canDrag = canDragCalendarItem(ev);
                  return (
                    <div
                      key={`${ev.id}-w${wIdx}`}
                      data-entity-id={ev.masterId}
                      data-readonly={ev.readOnly ? 'true' : undefined}
                      data-quote-boundary="true"
                      draggable={canDrag}
                      onMouseDownCapture={(e) => handleQuoteDraggableMouseDown(e, canDrag)}
                      onDragStart={(e) => {
                        if (!canDrag) return;
                        startDrag(e, {
                          kind: 'event',
                          id: ev.masterId,
                          version: ev.version,
                          durationMinutes: 60,
                          origDate: ev.startDate,
                          origEndDate: ev.endDate || ev.startDate,
                          origStart: ev.startTime || '',
                          origEnd: ev.endTime || '',
                          allDaySource: ev.allDay || !ev.startTime,
                          isRecurring: Boolean(ev.rrule || ev.isRecurringInstance),
                        });
                      }}
                      onDragEnd={endDragCleanup}
                      className={`cal-multiday-bar ${eventAccentClass(ev)} cal-col-start-${span.colStart} cal-col-span-${span.colSpan}`}
                      onClick={() => { if (isSelectionDragClick()) return; onOpenItem(ev); }}
                      title={ev.title}
                    >
                      {ev.readOnly ? <LockIcon /> : null}
                      <span
                        className="cal-multiday-title select-text"
                        {...quoteBodyAttrs({ entityType: 'event', entityId: ev.masterId, projectId: ev.projectId ?? null, field: 'title', version: ev.version })}
                      >
                        {ev.title}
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
                    </div>
                  );
                })}
              </div>
            ) : null}

            <div className="cal-month-days-row">
              {weekRow.map((cell) => {
                const dayItems = rangeItems.filter(
                  (it) => it.startDate === cell.ymd && it.endDate === cell.ymd
                );
                const dayBadge = getDayBadge(cell.ymd, holidayOverrides);
                const dropKey = `month:${cell.ymd}`;
                return (
                  <div
                    key={cell.ymd}
                    data-date={cell.ymd}
                    className={`cal-month-cell${cell.inCurrentMonth ? '' : ' is-outside'}${
                      dropTargetKey === dropKey ? ' is-drop-over' : ''
                    }`}
                    onDragOver={(e) => {
                      if (!isInternalCalendarDragTypes(e.dataTransfer?.types)) {
                        if (dropTargetKey) onSetDropTargetKey(null);
                        return;
                      }
                      e.preventDefault();
                      if (dropTargetKey !== dropKey) onSetDropTargetKey(dropKey);
                    }}
                    onDragLeave={() => {
                      if (dropTargetKey === dropKey) onSetDropTargetKey(null);
                    }}
                    onDrop={(e) => onDropOnDate(e, cell.ymd)}
                    onClick={() => { if (isSelectionDragClick()) return; onQuickCreate(cell.ymd); }}
                  >
                    <div className="cal-month-cell-head">
                      <div className="cal-month-cell-head-left">
                        <button
                          type="button"
                          className={`cal-day-num tabular-nums${cell.isToday ? ' is-today' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectDay(cell.ymd);
                          }}
                        >
                          {cell.dayNum}
                        </button>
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
                      <button
                        type="button"
                        className="cal-cell-add"
                        aria-label={`在 ${cell.ymd} 新建日程`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onQuickCreate(cell.ymd);
                        }}
                      >
                        +
                      </button>
                    </div>

                    {dayItems.slice(0, 3).map((it) => {
                      const isDone = it.kind === 'task_block' && it.status === 'done';
                      const dur =
                        it.startTime && it.endTime
                          ? Math.max(
                              30,
                              (timeToMinutes(it.endTime) ?? 0) -
                                (timeToMinutes(it.startTime) ?? 0)
                            )
                          : 60;
                      const canDrag = canDragCalendarItem(it);
                      return (
                        <div
                          key={it.id}
                          data-entity-id={it.masterId}
                          data-readonly={it.readOnly ? 'true' : undefined}
                          data-quote-boundary="true"
                          draggable={canDrag}
                          onMouseDownCapture={(e) => handleQuoteDraggableMouseDown(e, canDrag)}
                          onDragStart={(e) => {
                            if (!canDrag) return;
                            startDrag(e, {
                              kind: it.kind === 'task_block' ? 'task_block' : 'event',
                              id: it.masterId,
                              version: it.version,
                              durationMinutes: dur,
                              origDate: it.startDate,
                              origEndDate: it.endDate || it.startDate,
                              origStart: it.startTime,
                              origEnd: it.endTime,
                              allDaySource: it.kind === 'event' && (it.allDay || !it.startTime),
                              isRecurring:
                                it.kind === 'event' &&
                                Boolean(it.rrule || it.isRecurringInstance),
                            });
                          }}
                          onDragEnd={endDragCleanup}
                          className={`cal-month-pill ${eventAccentClass(it)}${
                            isDone ? ' is-done' : ''
                          }${highlightedId === it.masterId ? ' pulse-highlight' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (isSelectionDragClick()) return;
                            onOpenItem(it);
                          }}
                        >
                          {it.kind === 'task_block' ? (
                            <button
                              type="button"
                              className={`cal-mini-check${isDone ? ' checked' : ''}`}
                              aria-label={`勾选任务 ${it.title}`}
                              disabled={!canToggleCalendarTaskDone(it)}
                              onClick={(e) => onToggleTaskBlockDone(e, it)}
                            >
                              {isDone ? '✓' : ''}
                            </button>
                          ) : null}
                          {it.startTime ? (
                            <span className="tabular-nums muted">{it.startTime}</span>
                          ) : null}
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

                    {dayItems.length > 3 ? (
                      <button
                        type="button"
                        className="cal-more-btn tabular-nums"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectDay(cell.ymd);
                        }}
                      >
                        +{dayItems.length - 3} 更多
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </section>
  );
}
