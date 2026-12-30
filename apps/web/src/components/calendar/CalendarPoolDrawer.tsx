import React from 'react';
import { computeCriticalDate } from '@workbench/shared';
import type { ProjectItem, TaskItem } from '../../lib/types';
import { quoteBodyAttrs } from '../../lib/selection-quote';
import { GripIcon } from '../Icons';
import { handleQuoteDraggableMouseDown, useCalendarQuoteSelectionGuard, type CalendarDragPayload } from './CalendarModals';

export interface CalendarPoolDrawerProps {
  open: boolean;
  isWideViewport: boolean;
  unscheduledTasks: TaskItem[];
  projectMap: Map<string, ProjectItem>;
  onClose: () => void;
  startDrag: (e: React.DragEvent, payload: CalendarDragPayload) => void;
  endDragCleanup: () => void;
  onScheduleTask: (task: TaskItem) => void;
}

export function CalendarPoolDrawer({
  open,
  isWideViewport,
  unscheduledTasks,
  projectMap,
  onClose,
  startDrag,
  endDragCleanup,
  onScheduleTask,
}: CalendarPoolDrawerProps) {
  const isSelectionDragClick = useCalendarQuoteSelectionGuard();
  if (!open) return null;

  const aside = (
    <aside
      className={`cal-pool-pane${isWideViewport ? '' : ' is-drawer'}`}
      aria-label="待排期任务池"
    >
      <div className="card-head cal-pool-head">
        <h2 className="card-title">待排期任务池</h2>
        <div className="cal-pool-head-actions">
          <span className="pill pill-orange tabular-nums">{unscheduledTasks.length}</span>
          <button
            type="button"
            className="cal-pool-close"
            aria-label="关闭待排期任务池"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
      </div>

      <div className="cal-pool-body">
        <div className="cal-pool-hint muted small">拖动抓手或卡片空白处排入日历，或点「排入」</div>

        {unscheduledTasks.length === 0 ? (
          <div className="empty-state cal-pool-empty">待办都已排好时间</div>
        ) : (
          unscheduledTasks.map((t) => {
            const cd = computeCriticalDate(t);
            const proj = t.project_id ? projectMap.get(t.project_id) : null;
            const canDrag = t.canEdit !== false;
            return (
              <div
                key={t.id}
                className="cal-pool-card"
                draggable={canDrag}
                data-pool-task-id={t.id}
                data-quote-boundary="true"
                onMouseDownCapture={(e) => handleQuoteDraggableMouseDown(e, canDrag)}
                onDragStart={(e) => {
                  if (!canDrag) return;
                  startDrag(e, {
                    kind: 'pool_task',
                    id: t.id,
                    version: t.version,
                    durationMinutes: 60,
                    origDate: undefined,
                    origStart: undefined,
                  });
                }}
                onDragEnd={endDragCleanup}
              >
                {canDrag ? (
                  <span
                    className="cal-drag-handle cal-pool-drag-handle"
                    data-drag-handle="calendar-item"
                    aria-label="拖动调整日程"
                    title="拖动调整日程"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <GripIcon size={12} />
                  </span>
                ) : null}
                <div className="cal-pool-card-body">
                  <div
                    className="task-title cal-pool-title select-text"
                    {...quoteBodyAttrs({ entityType: 'task', entityId: t.id, projectId: t.project_id ?? null, field: 'title', version: t.version })}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (isSelectionDragClick() || !canDrag) return;
                      onScheduleTask(t);
                    }}
                  >
                    {t.title}
                  </div>
                  <div className="task-meta">
                    {proj ? <span className="pill">{proj.name}</span> : null}
                    <span
                      className={`pill ${
                        t.priority === '高'
                          ? 'pill-red'
                          : t.priority === '低'
                            ? ''
                            : 'pill-blue'
                      }`}
                    >
                      {t.priority}
                    </span>
                    {cd ? <span className="tabular-nums cal-pool-due">{cd}</span> : null}
                  </div>
                </div>
                {canDrag ? (
                  <button
                    type="button"
                    className="btn btn-sm cal-pool-schedule-btn"
                    onClick={() => onScheduleTask(t)}
                  >
                    排入
                  </button>
                ) : (
                  <span className="pill">仅查看</span>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );

  if (isWideViewport) {
    return <div className="cal-pool-slot">{aside}</div>;
  }

  return (
    <>
      {aside}
      <div className="cal-pool-scrim" aria-hidden="true" onClick={onClose} />
    </>
  );
}
