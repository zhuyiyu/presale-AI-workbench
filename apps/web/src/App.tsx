import React, { useEffect, useRef, useState } from 'react';
import { resolveModuleEnabled } from '@workbench/shared';
import { todayYmdLocal } from './lib/api';
import {
  checkSidecarHealth,
  initialSidecarStatusState,
  isTauriDesktop,
  openDesktopMainWindow,
  restartSidecar,
  sendDesktopNotification,
  sendShutdownReminderWithResult,
  transitionSidecarStatus,
} from './lib/desktop';
import { subscribeDesktopShutdownReminder } from './lib/desktop-ipc';
import { AssistantPanel } from './components/AssistantPanel';
import { CloudPairingGuide } from './components/CloudPairingGuide';
import { SelectionQuoteToolbar } from './components/SelectionQuoteToolbar';
import {
  DailyShutdownModal,
  isShutdownCommitted,
  isShutdownDismissed,
  markShutdownDismissed,
  shouldAutoOpenShutdown,
  shouldShowShutdownDesktopReminder,
} from './components/DailyShutdownModal';
import { DesktopCloseConfirmHost } from './components/DesktopCloseConfirmModal';
import { FirstUseOnboarding } from './components/FirstUseOnboarding';
import { QuickCaptureModal } from './components/QuickCaptureModal';
import {
  AdminIcon,
  AppsIcon,
  BoardIcon,
  BrandLogoIcon,
  CalendarIcon,
  LearningIcon,
  LogoutIcon,
  NewsIcon,
  NotesIcon,
  ProjectsIcon,
  ReviewIcon,
  SettingsIcon,
  TasksIcon,
  TodayIcon,
  ZapIcon,
} from './components/Icons';
import type { ViewId } from './lib/types';
import { useWorkbench, WorkbenchProvider } from './store/useWorkbenchStore';
import type { GlobalModalId } from './store/useWorkbenchStore';
import { LoginView } from './views/LoginView';
import { TodayView } from './views/TodayView';

const AdminView = React.lazy(() =>
  import('./views/AdminView').then((m) => ({ default: m.AdminView }))
);
const CalendarView = React.lazy(() =>
  import('./views/CalendarView').then((m) => ({ default: m.CalendarView }))
);
const SettingsView = React.lazy(() =>
  import('./views/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const ProjectsView = React.lazy(() =>
  import('./views/ProjectsView').then((m) => ({ default: m.ProjectsView }))
);
const TasksView = React.lazy(() =>
  import('./views/TasksView').then((m) => ({ default: m.TasksView }))
);
const NotesView = React.lazy(() =>
  import('./views/NotesView').then((m) => ({ default: m.NotesView }))
);
const ReviewView = React.lazy(() =>
  import('./views/ReviewView').then((m) => ({ default: m.ReviewView }))
);
const LearningView = React.lazy(() =>
  import('./views/LearningView').then((m) => ({ default: m.LearningView }))
);
const NewsView = React.lazy(() =>
  import('./views/NewsView').then((m) => ({ default: m.NewsView }))
);
const AppsView = React.lazy(() =>
  import('./views/AppsView').then((m) => ({ default: m.AppsView }))
);
const WidgetView = React.lazy(() =>
  import('./views/WidgetView').then((m) => ({ default: m.WidgetView }))
);

const VIEW_META: Record<ViewId, { title: string; sub: string }> = {
  today: { title: '今日聚焦', sub: '今天的任务和日程' },
  calendar: { title: '日历', sub: '日程、任务时间块与自然语言快速排期' },
  learning: { title: '每日一知', sub: '阅读与练习' },
  tasks: { title: '全部任务', sub: '查看、归类或重新打开任务' },
  projects: { title: '项目', sub: '筛选、排序与维护项目' },
  board: { title: '阶段看板', sub: '按阶段拖动项目卡片切换阶段' },
  notes: { title: '随手记', sub: '记录沟通、会议、需求变更与厂商反馈' },
  review: { title: '周月复盘', sub: '每周复盘与每月分析草稿' },
  apps: { title: '应用导航', sub: '原有应用卡片与访问入口' },
  news: { title: '新闻', sub: '个性化信息中心' },
  settings: { title: '设置', sub: '调整助手与新闻整理模型' },
  admin: { title: '管理后台', sub: '多账号权限、功能模块开关与安全审计' },
};

const NAV_ICONS: Partial<Record<ViewId, React.ReactNode>> = {
  today: <TodayIcon />,
  calendar: <CalendarIcon />,
  learning: <LearningIcon />,
  tasks: <TasksIcon />,
  projects: <ProjectsIcon />,
  board: <BoardIcon />,
  notes: <NotesIcon />,
  review: <ReviewIcon />,
  apps: <AppsIcon />,
  news: <NewsIcon />,
};

interface TopbarAction {
  label: string;
  modal: Exclude<GlobalModalId, null>;
  kind?: 'primary' | 'eod';
}

const TOPBAR_ACTIONS: Partial<Record<ViewId, TopbarAction[]>> = {
  today: [
    { label: '下班总结', modal: 'daily_shutdown', kind: 'eod' },
    { label: '新增任务', modal: 'new_task' },
    { label: '新建项目', modal: 'new_project', kind: 'primary' },
  ],
  projects: [
    { label: '阶段模板', modal: 'stage_templates' },
    { label: '新建项目', modal: 'new_project', kind: 'primary' },
  ],
  board: [
    { label: '阶段模板', modal: 'stage_templates' },
    { label: '新建项目', modal: 'new_project', kind: 'primary' },
  ],
  review: [{ label: '下班总结', modal: 'daily_shutdown', kind: 'eod' }],
};

const WEEKDAYS_ZH = ['日', '一', '二', '三', '四', '五', '六'];

function todaySubtitle(): string {
  const d = new Date();
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 周${WEEKDAYS_ZH[d.getDay()]}`;
}

function WorkbenchShell() {
  const {
    booting,
    edition,
    standaloneDesktop,
    standaloneLockEnabled,
    bootstrapGate,
    dismissBootstrapGate,
    completeBootstrap,
    pairingRequired,
    actor,
    accountGeneration,
    capabilities,
    activeView,
    setActiveView,
    assistantOpen,
    setAssistantOpen,
    mobileSidebarOpen,
    setMobileSidebarOpen,
    learningDays,
    unreadLearningCount,
    pendingCaptureCount,
    settings,
    healthMeta,
    sseStatus,
    pendingSyncNotice,
    applyPendingSync,
    logout,
    globalModal,
    setGlobalModal,
    toasts,
  } = useWorkbench();

  const [sidecarState, setSidecarState] = useState(initialSidecarStatusState);
  const [checkingSidecar, setCheckingSidecar] = useState(false);
  const eodAutoDismissedRef = useRef<string | null>(null);
  const eodDesktopNotifiedRef = useRef<string | null>(null);
  const eodCheckRef = useRef<((opts?: { notify?: boolean }) => void) | null>(null);

  useEffect(() => {
    if (!actor || booting) {
      eodCheckRef.current = null;
      return;
    }
    const checkEveningShutdown = (opts?: { notify?: boolean }) => {
      const today = todayYmdLocal();
      const userKey = `${actor.userId}:${today}`;
      const now = new Date();
      const nowMinutes = now.getHours() * 60 + now.getMinutes();
      const committedToday = isShutdownCommitted(actor.userId, today);
      const dismissedThisSession =
        eodAutoDismissedRef.current === userKey || isShutdownDismissed(actor.userId, today);
      const decision = shouldAutoOpenShutdown({
        loggedIn: true,
        booting: false,
        patrolPrefsRaw: settings.patrol_prefs,
        nowMinutes,
        committedToday,
        dismissedThisSession,
        modalOpen: globalModal !== null,
      });
      if (!decision.pastEodTime || committedToday) return;
      if (
        opts?.notify !== false &&
        shouldShowShutdownDesktopReminder({
          pastEodTime: decision.pastEodTime,
          committedToday,
          summaryOpen: globalModal === 'daily_shutdown',
          alreadyNotified: eodDesktopNotifiedRef.current === userKey,
          notificationPrefsRaw: settings.desktop_notifications,
        })
      ) {
        eodDesktopNotifiedRef.current = userKey;
        const title = '下班总结时间到了';
        const body = '可以打开工作台一键确认今日未完成任务与明日重点';
        void (async () => {
          if (!isTauriDesktop()) return;
          const result = await sendShutdownReminderWithResult(title, body, false);
          if (!result.ok) {
            // Keep the generic notification command as a soft fallback for shells
            // without the shutdown reminder contract.
            await sendDesktopNotification(title, body);
          }
        })();
      }
      if (decision.shouldOpen) {
        setGlobalModal('daily_shutdown');
      }
    };
    eodCheckRef.current = checkEveningShutdown;
    checkEveningShutdown();
    const timer = window.setInterval(checkEveningShutdown, 60_000);
    return () => {
      window.clearInterval(timer);
      eodCheckRef.current = null;
    };
  }, [actor, booting, globalModal, setGlobalModal, settings.desktop_notifications, settings.patrol_prefs]);

  useEffect(() => {
    return subscribeDesktopShutdownReminder(() => {
      if (actor) {
        const today = todayYmdLocal();
        eodDesktopNotifiedRef.current = `${actor.userId}:${today}`;
      }
      // The native reminder was already shown by the shell; only open the summary.
      eodCheckRef.current?.({ notify: false });
    });
  }, [actor]);

  const applySidecarCheck = (res: Awaited<ReturnType<typeof checkSidecarHealth>>) => {
    setSidecarState((prev) =>
      res.ok
        ? transitionSidecarStatus(prev, { type: 'health_checked', alive: res.status.alive })
        : transitionSidecarStatus(prev, { type: 'health_check_failed', error: res.error })
    );
  };

  useEffect(() => {
    if (!standaloneDesktop || !isTauriDesktop()) return;
    if (sseStatus === 'connected') {
      setSidecarState((prev) => transitionSidecarStatus(prev, { type: 'sse_connected' }));
      return;
    }
    if (sseStatus !== 'offline') return;
    let active = true;
    void checkSidecarHealth().then((res) => {
      if (!active) return;
      applySidecarCheck(res);
    });
    return () => {
      active = false;
    };
  }, [standaloneDesktop, sseStatus]);

  const handleRecheckSidecar = async () => {
    if (checkingSidecar || sidecarState.phase === 'restarting') return;
    setCheckingSidecar(true);
    try {
      applySidecarCheck(await checkSidecarHealth());
    } finally {
      setCheckingSidecar(false);
    }
  };

  const handleRestartSidecar = async () => {
    if (sidecarState.phase === 'restarting') return;
    setSidecarState((prev) => transitionSidecarStatus(prev, { type: 'restart_started' }));
    const res = await restartSidecar();
    if (res.ok && res.status.alive === true) {
      setSidecarState((prev) => transitionSidecarStatus(prev, { type: 'restart_succeeded' }));
    } else {
      setSidecarState((prev) =>
        transitionSidecarStatus(prev, { type: 'restart_failed', error: res.ok ? undefined : res.error })
      );
    }
  };

  // Global Ctrl/Cmd+K shortcut for Quick Capture (M3)
  useEffect(() => {
    if (!actor) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setGlobalModal(globalModal === 'quick_capture' ? null : 'quick_capture');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [actor, globalModal, setGlobalModal]);

  const canSeeAdmin = capabilities.manageAccounts;
  const settingsLoaded = Object.keys(settings).length > 0;
  const moduleVisible = (key: 'calendar' | 'learning' | 'apps' | 'news'): boolean =>
    resolveModuleEnabled(actor, key, { settingsLoaded });
  const isViewAllowed = (view: ViewId): boolean => {
    if (view === 'admin') return canSeeAdmin;
    if (view === 'settings') return true;
    if (view === 'calendar') return moduleVisible('calendar');
    if (view === 'learning') return moduleVisible('learning');
    if (view === 'apps') return moduleVisible('apps');
    if (view === 'news') return moduleVisible('news');
    return true;
  };
  const activeViewAllowed = actor ? isViewAllowed(activeView) : true;
  const effectiveView: ViewId = activeViewAllowed ? activeView : 'today';

  // Auto-fallback to today when the current view becomes unauthorized (e.g. account switch or module disabled).
  useEffect(() => {
    if (!booting && actor && !activeViewAllowed) {
      setActiveView('today');
    }
  }, [booting, actor, activeViewAllowed, setActiveView]);

  if (booting) {
    return (
      <main className="login-shell">
        <div className="muted">正在连接个人工作台…</div>
      </main>
    );
  }

  if (pairingRequired) {
    return <CloudPairingGuide variant="page" useCredentialStore onPaired={async (cfg) => {
      const opened = await openDesktopMainWindow(cfg.serverUrl);
      if (!opened && typeof window !== 'undefined') window.location.assign(cfg.serverUrl);
    }} />;
  }
  if (!actor && bootstrapGate) {
    return <FirstUseOnboarding status={bootstrapGate} onCompleted={completeBootstrap} onGoLogin={dismissBootstrapGate} />;
  }

  if (!actor) {
    return <LoginView />;
  }

  const unreadLearning =
    learningDays.length > 0
      ? learningDays.some((d) => !d.progress.read)
      : unreadLearningCount > 0;
  const brandSubText = edition === 'personal' ? '' : actor.displayName || actor.username;

  const navItems: Array<{ id: ViewId; label: string; visible: boolean; dot?: boolean }> = [
    { id: 'today', label: '今日聚焦', visible: true },
    { id: 'calendar', label: '日历', visible: moduleVisible('calendar') },
    {
      id: 'learning',
      label: '每日一知',
      visible: moduleVisible('learning'),
      dot: unreadLearning,
    },
    { id: 'tasks', label: '全部任务', visible: true },
    { id: 'projects', label: '项目', visible: true },
    { id: 'board', label: '阶段看板', visible: true },
    { id: 'notes', label: '随手记', visible: true },
    { id: 'review', label: '周月复盘', visible: true },
    { id: 'apps', label: '应用导航', visible: moduleVisible('apps') },
    { id: 'news', label: '新闻', visible: moduleVisible('news') },
  ];

  const meta = VIEW_META[effectiveView];

  return (
    <div className={`app-shell ${assistantOpen ? 'assistant-open' : 'assistant-closed'}`}>
      {/* Mobile / Drawer Scrim */}
      <div
        className={`scrim${mobileSidebarOpen ? ' visible-sidebar' : ''}${
          assistantOpen ? ' visible-assistant' : ''
        }`}
        onClick={() => {
          setMobileSidebarOpen(false);
          if (window.innerWidth <= 1000) setAssistantOpen(false);
        }}
      />

      {/* Left Sidebar */}
      <aside className={`sidebar${mobileSidebarOpen ? ' mobile-open' : ''}`} aria-label="主导航">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <BrandLogoIcon />
          </span>
          <div>
            <div className="brand-name">个人工作台</div>
            <div className="brand-sub">{brandSubText}</div>
          </div>
        </div>

        <nav className="nav-list" aria-label="视图导航">
          {navItems
            .filter((item) => item.visible)
            .map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item${effectiveView === item.id ? ' active' : ''}`}
                onClick={() => setActiveView(item.id)}
              >
                <span className="nav-icon">{NAV_ICONS[item.id]}</span>
                <span>{item.label}</span>
                {item.dot ? <span className="nav-dot" aria-label="有未读更新" /> : null}
              </button>
            ))}
        </nav>

        <div className="sidebar-foot">
          <button
            type="button"
            className={`nav-item${effectiveView === 'settings' ? ' active' : ''}`}
            onClick={() => setActiveView('settings')}
          >
            <span className="nav-icon">
              <SettingsIcon />
            </span>
            <span>设置</span>
          </button>

          {canSeeAdmin ? (
            <button
              type="button"
              className={`nav-item${effectiveView === 'admin' ? ' active' : ''}`}
              onClick={() => setActiveView('admin')}
            >
              <span className="nav-icon">
                <AdminIcon />
              </span>
              <span>管理后台</span>
            </button>
          ) : null}

          {!(standaloneDesktop && !standaloneLockEnabled) ? (
            <button type="button" className="nav-item" onClick={() => void logout()}>
              <span className="nav-icon">
                <LogoutIcon />
              </span>
              <span>退出登录</span>
            </button>
          ) : null}

          <div
            className={`sync-status-row ${
              sseStatus === 'connected' ? 'is-saved' : sseStatus === 'connecting' ? 'is-pending' : 'is-offline'
            }`}
            role="status"
          >
            <span>
              {sseStatus === 'connected' ? '已保存' : sseStatus === 'connecting' ? '连接中…' : '离线'}
            </span>
          </div>
          {standaloneDesktop &&
          (sidecarState.phase === 'stopped' ||
            sidecarState.phase === 'check_failed' ||
            sidecarState.phase === 'restarting' ||
            sidecarState.phase === 'restart_failed') ? (
            <div className="sidebar-sidecar-row" role="alert" data-sidecar-status={sidecarState.phase}>
              <span className="sidebar-sidecar-text">
                {sidecarState.phase === 'restarting'
                  ? '正在重启本地服务…'
                  : sidecarState.phase === 'restart_failed'
                    ? '本地服务重启失败'
                    : sidecarState.phase === 'check_failed'
                      ? '本地服务状态检查失败'
                      : '本地服务已断开'}
              </span>
              {sidecarState.phase === 'restarting' ? null : (
                <button
                  type="button"
                  className="btn btn-sm sidebar-sidecar-btn"
                  disabled={checkingSidecar}
                  onClick={() =>
                    void (sidecarState.phase === 'check_failed'
                      ? handleRecheckSidecar()
                      : handleRestartSidecar())
                  }
                >
                  {sidecarState.phase === 'check_failed' ? (checkingSidecar ? '检查中…' : '重新检查') : '重新启动'}
                </button>
              )}
            </div>
          ) : null}
          <div className="sidebar-foot-sub" data-sidebar-health="true">
            {healthMeta ? healthMeta.snapshot.label : '状态检测中…'}
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="main-pane">
        <header className="topbar">
          <button
            type="button"
            className="icon-btn mobile-menu-btn"
            aria-label="打开导航菜单"
            onClick={() => setMobileSidebarOpen(!mobileSidebarOpen)}
          >
            ☰
          </button>
          <div className="topbar-title-wrap">
            <h1 className="topbar-title">{meta.title}</h1>
            {effectiveView === 'today' ? <p className="topbar-sub">{todaySubtitle()}</p> : null}
          </div>
          <div className="topbar-actions">
            {pendingSyncNotice ? (
              <button
                type="button"
                className="btn btn-sm sync-update-pill"
                onClick={() => void applyPendingSync()}
              >
                有新变更 · 同步
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-sm v31-topbar-capture-btn"
              title="闪念（Ctrl/⌘+K）"
              onClick={() => setGlobalModal('quick_capture')}
            >
              <ZapIcon size={14} />
              <span>闪念</span>
              {pendingCaptureCount > 0 ? (
                <span className="v31-count-pill">{pendingCaptureCount}</span>
              ) : null}
            </button>
            {(TOPBAR_ACTIONS[effectiveView] ?? []).map((a) => (
              <button
                key={a.modal}
                type="button"
                className={`btn btn-sm${a.kind === 'primary' ? ' btn-primary' : ''}`}
                onClick={() => setGlobalModal(a.modal)}
              >
                {a.kind === 'eod' ? <span className="topbar-dot" aria-hidden="true" /> : null}
                {a.label}
              </button>
            ))}
            {!assistantOpen ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost topbar-agent-btn"
                aria-label="打开个人 Agent"
                onClick={() => setAssistantOpen(true)}
              >
                <span className="agent-label-full">个人 Agent</span>
                <span className="agent-label-short">Agent</span>
              </button>
            ) : null}
          </div>
        </header>

        <div className="view-container">
          <React.Suspense
            key={`${accountGeneration}:${effectiveView}`}
            fallback={
              <div className="view-loading-skeleton muted small">正在加载页面…</div>
            }
          >
            {effectiveView === 'today' ? <TodayView /> : null}
            {effectiveView === 'calendar' ? <CalendarView /> : null}
            {effectiveView === 'learning' ? <LearningView /> : null}
            {effectiveView === 'tasks' ? <TasksView /> : null}
            {effectiveView === 'projects' ? <ProjectsView initialMode="table" /> : null}
            {effectiveView === 'board' ? <ProjectsView initialMode="board" /> : null}
            {effectiveView === 'notes' ? <NotesView /> : null}
            {effectiveView === 'review' ? <ReviewView /> : null}
            {effectiveView === 'apps' ? <AppsView /> : null}
            {effectiveView === 'news' ? <NewsView /> : null}
            {effectiveView === 'settings' ? <SettingsView /> : null}
            {effectiveView === 'admin' && canSeeAdmin ? <AdminView /> : null}
          </React.Suspense>
        </div>
      </main>

      {/* Right AI Assistant Pane */}
      {assistantOpen ? <AssistantPanel key={accountGeneration} /> : null}

      {/* V3.1 Global Modals: M3 Quick Capture & M5 Daily Shutdown */}
      {globalModal === 'quick_capture' ? (
        <QuickCaptureModal key={`${accountGeneration}:quick_capture`} onClose={() => setGlobalModal(null)} />
      ) : null}
      {globalModal === 'daily_shutdown' ? (
        <DailyShutdownModal
          key={`${accountGeneration}:daily_shutdown`}
          onClose={() => {
            const today = todayYmdLocal();
            if (actor) {
              eodAutoDismissedRef.current = `${actor.userId}:${today}`;
              markShutdownDismissed(actor.userId, today);
            }
            setGlobalModal(null);
          }}
        />
      ) : null}

      {/* Global mouse-selection 问 AI toolbar, shared with Ctrl/⌘+I */}
      <SelectionQuoteToolbar />

      {/* Floating Toast */}
      <div className="toast-stack" aria-live="polite">
        {toasts.slice(-1).map((t) => (
          <div
            key={t.id}
            className={`toast-item${t.tone === 'error' ? ' is-error' : t.tone === 'warning' ? ' is-warning' : ''}`}
          >
            <span className={`status-dot ${t.tone === 'error' ? 'red' : t.tone === 'warning' ? 'amber' : 'online'}`} />
            <span>{t.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function App() {
  if (typeof window !== 'undefined' && window.location.pathname.startsWith('/widget')) {
    return (
      <React.Suspense
        fallback={
          <main className="widget-viewport">
            <div className="muted small">正在加载悬浮待办…</div>
          </main>
        }
      >
        <WidgetView />
      </React.Suspense>
    );
  }
  return (
    <WorkbenchProvider>
      <WorkbenchShell />
      <DesktopCloseConfirmHost />
    </WorkbenchProvider>
  );
}
