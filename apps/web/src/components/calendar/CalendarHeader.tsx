import type { CalendarViewMode } from './CalendarModals';

export interface CalendarHeaderProps {
  viewMode: CalendarViewMode;
  onViewModeChange: (mode: CalendarViewMode) => void;
  periodTitle: string;
  loadingRange: boolean;
  onNavigatePeriod: (dir: -1 | 0 | 1) => void;
  poolOpen: boolean;
  unscheduledCount: number;
  onTogglePool: () => void;
  smartScheduleBusy: boolean;
  onSmartSchedule: () => void;
  onNewEvent: () => void;
}

export function CalendarHeader({
  viewMode,
  onViewModeChange,
  periodTitle,
  loadingRange,
  onNavigatePeriod,
  poolOpen,
  unscheduledCount,
  onTogglePool,
  smartScheduleBusy,
  onSmartSchedule,
  onNewEvent,
}: CalendarHeaderProps) {
  return (
    <div className="cal-header-bar">
      <div className="cal-header-left">
        <div className="cal-nav-group">
          <button
            type="button"
            className="btn btn-sm cal-nav-btn"
            aria-label="上一周期"
            onClick={() => onNavigatePeriod(-1)}
          >
            ←
          </button>
          <button
            type="button"
            className="btn btn-sm cal-today-btn"
            onClick={() => onNavigatePeriod(0)}
          >
            今天
          </button>
          <button
            type="button"
            className="btn btn-sm cal-nav-btn"
            aria-label="下一周期"
            onClick={() => onNavigatePeriod(1)}
          >
            →
          </button>
        </div>
        <span className="cal-period-label tabular-nums">{periodTitle}</span>
        {loadingRange ? <span className="cal-sync-hint muted small">同步中…</span> : null}
      </div>

      <div className="cal-header-right">
        <div className="seg-tabs" role="tablist" aria-label="日历视图切换">
          {(
            [
              ['month', '月', '月视图'],
              ['week', '周', '周视图'],
              ['day', '日', '日视图'],
            ] as const
          ).map(([mode, label, ariaLabel]) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-label={ariaLabel}
              aria-selected={viewMode === mode}
              className={`seg-tab${viewMode === mode ? ' active' : ''}`}
              onClick={() => onViewModeChange(mode)}
            >
              {label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`btn btn-sm cal-pool-toggle${poolOpen ? ' is-active' : ''}`}
          onClick={onTogglePool}
        >
          待排期 ({unscheduledCount})
        </button>

        <button
          type="button"
          className="btn btn-sm btn-ai-assist"
          data-smart-schedule-btn="true"
          disabled={smartScheduleBusy}
          onClick={() => void onSmartSchedule()}
        >
          {smartScheduleBusy ? '排期中…' : '智能排期'}
        </button>

        <button
          type="button"
          className="btn btn-primary btn-sm cal-new-btn"
          onClick={onNewEvent}
        >
          <span>
            + 新建<span className="cal-new-suffix">日程</span>
          </span>
        </button>
      </div>
    </div>
  );
}
