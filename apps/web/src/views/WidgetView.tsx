import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeCriticalDate,
  normalizeWorkSchedulePrefs,
  parseNaturalLanguageSchedule,
} from '@workbench/shared';
import { buildWidgetWeeklyTodoGroups, summarizeWidgetWeekProgress } from '../lib/widget-weekly-todos';
import { BrandLogoIcon, PinIcon } from '../components/Icons';
import { CloudPairingGuide } from '../components/CloudPairingGuide';
import { VoiceInputRow } from '../components/VoiceInput';
import { fetchVoiceStatus, normalizeHttpOrigin, resolveApiTargetUrl, setCsrfToken, setStandaloneHandshake, setStandaloneMode, todayYmdLocal } from '../lib/api';
import {
  invokeTauri,
  isTauriDesktop,
  listenTauriEvent,
  openDesktopMainWindow,
  resolveDesktopModeInfo,
  sendDesktopNotification,
  type DesktopMode,
} from '../lib/desktop';
import { openMainWorkbenchTarget, DESKTOP_PAIRING_CHANGED_EVENT } from '../lib/desktop-ipc';
import { DEFAULT_VOICE_STATUS } from '../store/useWorkbenchStore';
import {
  bumpWidgetPairingVersion,
  clearVerifiedIdentityForOriginAndVersionLocked,
  clearVerifiedIdentityIfMatchesLocked,
  enqueueOfflineOpLocked,
  loadPendingQueue,
  loadVerifiedIdentityLocked,
  projectSnapshotWithOps,
  readWidgetPairingVersion,
  reconcileSnapshotWithQueueLocked,
  WIDGET_PAIRING_VERSION_KEY,
  loadWidgetConnection,
  loadWidgetConnectionAsync,
  loadWidgetSnapshot,
  makeIdempotencyKey,
  normalizePartitionKey,
  quarantineLegacyUnownedRecords,
  replayPendingQueue,
  saveVerifiedIdentityLocked,
  saveWidgetConnectionLocked,
  type OfflineQueuedOp,
  type WidgetBootstrapSnapshot,
  type WidgetConnectionConfig,
  type WidgetIdentityKey,
} from '../lib/offline/sync-queue';
import { createAuthSseClient } from '../lib/sse-client';
import {
  computeFreeSlots,
  findCurrentTimelineEventId,
  formatTimelineMeta,
  isTimelineEventPast,
  sortTodayTimeline,
} from '../lib/today-timeline';
import {
  WIDGET_AUTH_EXPIRED_NOTICE,
  WIDGET_FORBIDDEN_NOTICE,
  WIDGET_SAVE_FAILED_NOTICE,
  transitionVoiceUnconfiguredNotice,
} from '../lib/widget-voice-notice';
import { clearPairingBindingOnAuthRevoked } from '../lib/onboarding-flow';
import type { DesktopNotificationPrefs, TaskItem, VoiceSttPublicView } from '../lib/types';

const WIDGET_COLLAPSED_KEY = 'wb_v3_widget_collapsed';

const DEFAULT_NOTIFICATION_PREFS: DesktopNotificationPrefs = {
  enabled: true,
  meetingBefore10m: true,
  eodReady: true,
};

function loadInitialCollapsed(): boolean {
  if (!isTauriDesktop()) return false;
  try {
    const raw = localStorage.getItem(WIDGET_COLLAPSED_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

function formatMonthDay(ymd: string): string {
  if (!ymd || ymd.length < 10) return '';
  return `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}`;
}

function formatTodayLabel(ymd: string): string {
  if (!ymd || ymd.length < 10) return '';
  return `${Number(ymd.slice(5, 7))}月${Number(ymd.slice(8, 10))}日`;
}

export interface WidgetUnconnectedGuideProps {
  standalone?: boolean;
  onOpenMainWorkbench: () => void;
}

export function WidgetUnconnectedGuide({ standalone = false, onOpenMainWorkbench }: WidgetUnconnectedGuideProps) {
  return (
    <div className="widget-connect-box widget-unconnected-guide" data-widget-unconnected="true" onDoubleClick={onOpenMainWorkbench}>
      <div className="widget-unconnected-icon" aria-hidden="true"><BrandLogoIcon size={22} /></div>
      <strong className="widget-unconnected-title">{standalone ? '主工作台尚未解锁' : '尚未连接主工作台'}</strong>
      <p className="muted small widget-unconnected-desc">
        {standalone
          ? '请先在主工作台完成解锁，就绪后悬浮窗会自动同步本周待办与今日日程。'
          : '请先在主工作台完成配置并登录连接，就绪后悬浮窗会自动同步本周待办与今日日程。'}
      </p>
      <div className="widget-unconnected-actions">
        <button type="button" className="btn btn-primary btn-sm" onClick={onOpenMainWorkbench}>打开主工作台</button>
      </div>
    </div>
  );
}

export function WidgetView() {
  const today = todayYmdLocal();
  const desktopShell = isTauriDesktop();
  const [conn, setConn] = useState<WidgetConnectionConfig>({ serverUrl: '', token: '' });
  const [showConnectForm, setShowConnectForm] = useState(false);
  const [desktopMode, setDesktopMode] = useState<DesktopMode>('web');
  const [desktopReady, setDesktopReady] = useState(false);
  const [desktopModeConfirmed, setDesktopModeConfirmed] = useState(!desktopShell);
  const [desktopModeError, setDesktopModeError] = useState('');
  const [desktopModeRetryTick, setDesktopModeRetryTick] = useState(0);
  const [standaloneUrl, setStandaloneUrl] = useState<string | null>(null);
  const [standaloneSecret, setStandaloneSecret] = useState<string | null>(null);

  const [pinned, setPinned] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => loadInitialCollapsed());
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [quickInput, setQuickInput] = useState('');
  const [tab, setTab] = useState<'tasks' | 'schedule'>('tasks');
  const [quickKind, setQuickKind] = useState<'auto' | 'task' | 'event' | 'capture'>('auto');
  const [voiceStatus, setVoiceStatus] = useState<VoiceSttPublicView>(DEFAULT_VOICE_STATUS);
  const [voiceAutoStartSignal, setVoiceAutoStartSignal] = useState(0);
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const voiceStatusRef = useRef<VoiceSttPublicView>(DEFAULT_VOICE_STATUS);
  voiceStatusRef.current = voiceStatus;
  const collapsedRef = useRef<boolean>(collapsed);
  collapsedRef.current = collapsed;
  const orbPointerDownRef = useRef<{ x: number; y: number; dragged: boolean } | null>(null);
  const desktopSizeSyncedRef = useRef(false);
  const notifPrefsRef = useRef<DesktopNotificationPrefs>({ ...DEFAULT_NOTIFICATION_PREFS });
  const standaloneBootstrapRef = useRef<Promise<void> | null>(null);
  const voiceLoadSeqRef = useRef(0);

  const [identity, setIdentity] = useState<WidgetIdentityKey | null>(null);
  const identityRef = useRef<WidgetIdentityKey | null>(null);
  const confirmedSnapshotRef = useRef<WidgetBootstrapSnapshot | null>(null);
  const inFlightOpsRef = useRef<Map<string, OfflineQueuedOp>>(new Map());
  const identityGenRef = useRef(0);
  const widgetAbortRef = useRef<AbortController>(new AbortController());
  const authPauseBypassRef = useRef(false);
  const [snapshot, setSnapshot] = useState<WidgetBootstrapSnapshot | null>(null);
  const [pendingCount, setPendingCount] = useState<number>(0);
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );
  const [authRequired, setAuthRequired] = useState(false);
  const [statusNotice, setStatusNotice] = useState('');
  const [csrfToken, setCsrfTokenState] = useState('');

  const apiBase = useMemo(() => {
    if (desktopMode === 'standalone-sidecar') {
      return normalizeHttpOrigin(standaloneUrl) ?? '';
    }
    return conn.serverUrl ? (normalizeHttpOrigin(conn.serverUrl) ?? '') : '';
  }, [desktopMode, standaloneUrl, conn.serverUrl]);
  const shouldAttachStandaloneHandshake = useCallback(
    (targetUrl: string): boolean => {
      if (desktopMode !== 'standalone-sidecar' || !standaloneSecret) return false;
      const trustedOrigin = normalizeHttpOrigin(standaloneUrl);
      if (!trustedOrigin) return false;
      try {
        const base =
          typeof window !== 'undefined' && window.location
            ? normalizeHttpOrigin(window.location.origin) ?? trustedOrigin
            : trustedOrigin;
        const targetOrigin = normalizeHttpOrigin(targetUrl ? new URL(targetUrl, base).toString() : base);
        return Boolean(targetOrigin) && targetOrigin === trustedOrigin;
      } catch {
        return false;
      }
    },
    [desktopMode, standaloneSecret, standaloneUrl]
  );

  const buildApiUrl = useCallback(
    (path: string): string => {
      if (desktopMode === 'standalone-sidecar') {
        return resolveApiTargetUrl(path, standaloneUrl) ?? '';
      }
      if (conn.serverUrl) {
        return resolveApiTargetUrl(path, conn.serverUrl) ?? '';
      }
      return resolveApiTargetUrl(path) ?? '';
    },
    [conn.serverUrl, desktopMode, standaloneUrl]
  );

  const currentOrigin = useMemo(() => {
    if (apiBase) {
      return normalizeHttpOrigin(apiBase) ?? '';
    }
    if (desktopMode === 'standalone-sidecar') return '';
    return typeof window !== 'undefined' && window.location
      ? (normalizeHttpOrigin(window.location.origin) ?? '')
      : '';
  }, [apiBase, desktopMode]);

  const buildClearMatcher = useCallback(
    (id: WidgetIdentityKey | null | undefined, pvOverride?: string) => {
      if (!id) return undefined;
      const pvRes = pvOverride !== undefined ? { ok: true, version: pvOverride } : (id.pairingVersion ? { ok: true, version: id.pairingVersion } : readWidgetPairingVersion());
      const pv = pvRes.ok ? pvRes.version.trim() : "";
      const origin = (id.origin || "").trim();
      const tenantId = (id.tenantId || "").trim();
      const userId = (id.userId || "").trim();
      if (!origin || !tenantId || !userId || !pv) return undefined;
      return { origin, tenantId, userId, pairingVersion: pv };
    },
    []
  );

  const rebuildDisplayedSnapshot = useCallback((baseOverride?: WidgetBootstrapSnapshot | null) => {
    const base = baseOverride !== undefined ? baseOverride : confirmedSnapshotRef.current;
    if (!base) {
      setSnapshot(null);
      return;
    }
    setSnapshot(projectSnapshotWithOps(base, inFlightOpsRef.current.values()));
  }, []);

  const resetIdentityView = useCallback(() => {
    identityRef.current = null;
    setIdentity(null);
    setSnapshot(null);
    setPendingCount(0);
  }, []);

  const revokePairingBinding = useCallback(() => {
    if (desktopMode === 'standalone-sidecar') return;
    const revokedGen = identityGenRef.current;
    setConn({ serverUrl: '', token: '' });
    void clearPairingBindingOnAuthRevoked(401, (cfg) =>
      saveWidgetConnectionLocked(cfg, {
        useCredentialStore: desktopMode === 'cloud-thin',
        shouldCommit: () => identityGenRef.current === revokedGen,
      })
    );
  }, [desktopMode]);

  const invalidateWidgetAuth = useCallback(
    (
      notice?: string,
      opts?: {
        clearSharedIfMatches?: { origin: string; tenantId: string; userId: string; pairingVersion: string };
        clearSharedForOriginAndVersion?: { origin: string; pairingVersion: string };
      },
      authStatus?: number
    ) => {
      identityGenRef.current += 1;
      widgetAbortRef.current.abort();
      widgetAbortRef.current = new AbortController();
      resetIdentityView();
      confirmedSnapshotRef.current = null;
      inFlightOpsRef.current.clear();
      setQuickInput("");
      const clearPromise = opts?.clearSharedIfMatches
        ? clearVerifiedIdentityIfMatchesLocked(opts.clearSharedIfMatches)
        : opts?.clearSharedForOriginAndVersion
          ? clearVerifiedIdentityForOriginAndVersionLocked(
              opts.clearSharedForOriginAndVersion.origin,
              opts.clearSharedForOriginAndVersion.pairingVersion
            )
          : undefined;
      if (clearPromise) {
        void clearPromise.then((res) => {
          if (!res.writeResult.ok && res.writeResult.error) setStatusNotice(res.writeResult.error);
        });
      }
      if (authStatus === 401) revokePairingBinding();
      setAuthRequired(true);
      if (notice) setStatusNotice(notice);
    },
    [resetIdentityView, revokePairingBinding]
  );

  const invalidateWidgetAuthFor = useCallback(
    (id: WidgetIdentityKey | null | undefined, notice?: string, authStatus?: number) => {
      invalidateWidgetAuth(notice, { clearSharedIfMatches: buildClearMatcher(id) }, authStatus);
    },
    [buildClearMatcher, invalidateWidgetAuth]
  );

  // Cloud-thin: reload pairing state when the main window pairs, switches address, or unpairs.
  useEffect(() => {
    if (!desktopShell || desktopMode !== 'cloud-thin') return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listenTauriEvent(DESKTOP_PAIRING_CHANGED_EVENT, () => {
      void loadWidgetConnectionAsync({ useCredentialStore: true }).then((persisted) => {
        if (!active) return;
        identityGenRef.current += 1;
        widgetAbortRef.current.abort();
        widgetAbortRef.current = new AbortController();
        resetIdentityView();
        confirmedSnapshotRef.current = null;
        inFlightOpsRef.current.clear();
        setQuickInput('');
        setConn({ serverUrl: persisted.serverUrl, token: persisted.token });
        if (persisted.error) setStatusNotice(persisted.error);
        const connected =
          Boolean(persisted.serverUrl && persisted.token) && !persisted.conflict;
        if (connected) {
          setShowConnectForm(false);
          setAuthRequired(false);
        } else if (persisted.conflict) {
          setShowConnectForm(true);
          setAuthRequired(false);
        } else {
          setShowConnectForm(false);
          setAuthRequired(true);
        }
      });
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [desktopMode, desktopShell, resetIdentityView]);

  // Isolate any legacy unowned snapshot/queue records immediately on mount & listen for cross-window logout.
  useEffect(() => {
    const q = quarantineLegacyUnownedRecords();
    if (q.quarantinedSnapshot || q.quarantinedQueue) {
      setStatusNotice('检测到旧版无主离线记录，已安全隔离，不会自动归属当前账号');
    }
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === 'wb_auth_logout_ts' || evt.key === WIDGET_PAIRING_VERSION_KEY) {
        invalidateWidgetAuth();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [invalidateWidgetAuth]);

  // Desktop shell: transparent WebView background so the rounded card/orb floats cleanly.
  useEffect(() => {
    if (!desktopShell) return;
    document.documentElement.classList.add('wb-widget-transparent');
    return () => {
      document.documentElement.classList.remove('wb-widget-transparent');
    };
  }, [desktopShell]);

  // Desktop shell mode: standalone sidecar gets free auto-handshake; cloud-thin first-launch gets pairing card.
  useEffect(() => {
    let active = true;
    void resolveDesktopModeInfo().then((res) => {
      if (!active) return;
      if (!res.ok || (desktopShell && res.info.mode === 'web')) {
        setDesktopModeConfirmed(false);
        setDesktopModeError(res.ok ? '桌面模式未确认，请重试' : res.error);
        return;
      }
      const info = res.info;
      setDesktopModeError('');
      setDesktopModeConfirmed(true);
      setDesktopMode(info.mode);
      setStandaloneUrl(info.standaloneUrl);
      setStandaloneSecret(info.handshakeSecret);
      if (info.mode === "standalone-sidecar") {
        // Set standalone mode FIRST so missing/invalid sidecar URL never falls back to relative paths.
        setStandaloneMode(true);
      }
      if (info.handshakeSecret && info.standaloneUrl) {
        setStandaloneHandshake(info.handshakeSecret, info.standaloneUrl);
      } else {
        setStandaloneHandshake(null);
      }
      if (info.mode === 'standalone-sidecar') {
        // Never load or carry persisted cloud pairing URL/token in standalone sidecar mode.
        setConn({ serverUrl: '', token: '' });
        setDesktopReady(true);
      } else if (info.mode === 'cloud-thin') {
        void loadWidgetConnectionAsync({ useCredentialStore: true }).then((persisted) => {
          if (!active) return;
          setConn({ serverUrl: persisted.serverUrl, token: persisted.token });
          if (persisted.error) {
            setStatusNotice(persisted.error);
          }
          if ((!persisted.serverUrl && !persisted.token) || persisted.conflict) {
            setShowConnectForm(true);
            // First-launch pairing: expand once without overwriting the persisted preference.
            setCollapsed(false);
            void invokeTauri('set_widget_collapsed', { collapsed: false });
          }
          setDesktopReady(true);
        });
        return;
      } else {
        const persisted = loadWidgetConnection();
        setConn(persisted);
        setDesktopReady(true);
      }
    });
    return () => {
      active = false;
    };
    // Only inspect initial persisted connection on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktopModeRetryTick]);

  // Sync native widget window size once desktop mode + pairing state is resolved.
  useEffect(() => {
    if (!desktopReady || desktopMode === 'web' || !desktopShell) return;
    if (desktopMode === 'cloud-thin' && !conn.serverUrl && !conn.token) return;
    if (desktopSizeSyncedRef.current) return;
    desktopSizeSyncedRef.current = true;
    void invokeTauri('set_widget_collapsed', { collapsed });
  }, [collapsed, conn.serverUrl, conn.token, desktopMode, desktopReady, desktopShell]);

  // Standalone sidecar: establish local session cookie + CSRF token via handshake.
  useEffect(() => {
    if (desktopMode !== 'standalone-sidecar' || !standaloneSecret || !apiBase) {
      standaloneBootstrapRef.current = null;
      return;
    }
    const bootUrl = buildApiUrl('/api/auth/standalone-bootstrap');
    if (!shouldAttachStandaloneHandshake(bootUrl)) {
      standaloneBootstrapRef.current = null;
      return;
    }
    let active = true;
    const bootstrapPromise = fetch(bootUrl, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Workbench-Standalone': standaloneSecret,
      },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { csrfToken?: string } | null) => {
        if (active && data?.csrfToken) {
          setCsrfToken(data.csrfToken);
          setCsrfTokenState(data.csrfToken);
        }
      })
      .catch(() => {
        // handshake bootstrap is best-effort; direct handshake headers still authorize API calls
      });
    standaloneBootstrapRef.current = bootstrapPromise;
    return () => {
      active = false;
      if (standaloneBootstrapRef.current === bootstrapPromise) {
        standaloneBootstrapRef.current = null;
      }
    };
  }, [apiBase, buildApiUrl, desktopMode, shouldAttachStandaloneHandshake, standaloneSecret]);

  const buildHeaders = useCallback(
    (includeJson = false, targetUrl?: string): Record<string, string> => {
      const h: Record<string, string> = { Accept: 'application/json' };
      if (includeJson) h['Content-Type'] = 'application/json';
      const useToken = desktopMode !== 'standalone-sidecar' && Boolean(conn.token);
      if (useToken) {
        h.Authorization = `Bearer ${conn.token}`;
      } else if (csrfToken && includeJson) {
        h['X-CSRF-Token'] = csrfToken;
      }
      if (shouldAttachStandaloneHandshake(targetUrl ?? apiBase)) {
        h['X-Workbench-Standalone'] = standaloneSecret!;
      }
      return h;
    },
    [apiBase, conn.token, csrfToken, desktopMode, shouldAttachStandaloneHandshake, standaloneSecret]
  );

  // Verify identity triple (origin, tenantId, userId) via /api/auth/me before loading any snapshot/queue.
  useEffect(() => {
    if (!desktopReady) return;
    if (desktopMode === 'standalone-sidecar' && (!apiBase || !standaloneSecret)) return;
    if (desktopMode === 'cloud-thin' && !conn.serverUrl && !conn.token) return;
    let cancelled = false;
    const reqGen = ++identityGenRef.current;
    widgetAbortRef.current.abort();
    const controller = new AbortController();
    widgetAbortRef.current = controller;
    const meUrl = buildApiUrl('/api/auth/me');
    const pairingVerAtStartRes = readWidgetPairingVersion();
    const pairingVerAtStart = pairingVerAtStartRes.ok ? pairingVerAtStartRes.version : "";
    if (!pairingVerAtStartRes.ok && pairingVerAtStartRes.error) {
      setStatusNotice(pairingVerAtStartRes.error);
    }
    const useToken = desktopMode !== 'standalone-sidecar' && Boolean(conn.token);
    const headers: Record<string, string> = {};
    if (useToken) headers.Authorization = `Bearer ${conn.token}`;
    else if (shouldAttachStandaloneHandshake(meUrl)) headers['X-Workbench-Standalone'] = standaloneSecret!;

    const hasValidVerificationAfterLogout = (verifiedAtIso?: string): boolean => {
      if (!verifiedAtIso) return false;
      const verifiedTs = Date.parse(verifiedAtIso);
      if (!Number.isFinite(verifiedTs) || verifiedTs <= 0) return false;
      try {
        const rawLogout = localStorage.getItem('wb_auth_logout_ts');
        if (!rawLogout) return true;
        const logoutTs = Number(rawLogout);
        if (!Number.isFinite(logoutTs) || logoutTs <= 0) return true;
        return verifiedTs > logoutTs;
      } catch {
        return false;
      }
    };

    void fetch(meUrl, {
      credentials: useToken ? 'omit' : 'same-origin',
      headers,
      signal: controller.signal,
    })
      .then(async (r) => {
        if (cancelled || reqGen !== identityGenRef.current) return;
        if (r.status === 401 || r.status === 403) {
          const matcher = buildClearMatcher(identityRef.current, pairingVerAtStart);
          invalidateWidgetAuth(
            undefined,
            matcher
              ? { clearSharedIfMatches: matcher }
              : currentOrigin && pairingVerAtStart
                ? { clearSharedForOriginAndVersion: { origin: currentOrigin, pairingVersion: pairingVerAtStart } }
                : undefined,
            r.status
          );
          return;
        }
        if (!r.ok) {
          throw new Error(`auth_me_${r.status}`);
        }
        const d = (await r.json()) as {
          csrfToken?: string;
          actor?: { id?: string; userId?: string; tenantId?: string };
          user?: { id?: string; userId?: string; tenantId?: string };
        };
        if (cancelled || reqGen !== identityGenRef.current) return;
        if (d?.csrfToken) {
          setCsrfToken(d.csrfToken);
          setCsrfTokenState(d.csrfToken);
        }
        const principal = d?.actor ?? d?.user;
        const uid = String(principal?.userId ?? principal?.id ?? '').trim();
        if (!uid) {
          resetIdentityView();
          setAuthRequired(true);
          return;
        }
        const nextId: WidgetIdentityKey = {
          origin: currentOrigin,
          tenantId: String(principal?.tenantId ?? 'default').trim() || 'default',
          userId: uid,
        };
        const prevKey = identityRef.current ? normalizePartitionKey(identityRef.current) : '';
        const nextKey = normalizePartitionKey(nextId);
        if (prevKey !== nextKey) {
          setSnapshot(null);
          setPendingCount(0);
        }
        identityRef.current = nextId;
        authPauseBypassRef.current = true;
        setIdentity(nextId);
        setAuthRequired(false);
        const curPvAfterRes = readWidgetPairingVersion();
        if (!curPvAfterRes.ok) {
          setStatusNotice(curPvAfterRes.error || '配对版本读取失败，已停用离线恢复');
          return;
        }
        const curPvAfter = curPvAfterRes.version;
        if (curPvAfter !== pairingVerAtStart) {
          invalidateWidgetAuth('配对已变更，请重新配对');
          return;
        }
        let effectivePv = curPvAfter;
        if (!effectivePv) {
          const bumped = bumpWidgetPairingVersion();
          if (bumped.ok && bumped.version) {
            effectivePv = bumped.version;
          } else if (bumped.error) {
            setStatusNotice(bumped.error);
          }
        }
        if (effectivePv) {
          const idWithPv: WidgetIdentityKey = { ...nextId, pairingVersion: effectivePv };
          identityRef.current = idWithPv;
          void saveVerifiedIdentityLocked(idWithPv, effectivePv).then((savedId) => {
            if (!savedId.ok && savedId.error) setStatusNotice(savedId.error);
          });
        }
        const cached = loadWidgetSnapshot(nextId);
        if (cached) {
          confirmedSnapshotRef.current = cached;
          setSnapshot(cached);
        }
        setPendingCount(loadPendingQueue(nextId).length);
      })
      .catch(() => {
        if (cancelled || reqGen !== identityGenRef.current) return;
        // Offline cold start: read verified identity & pairingVersion inside the shared lock.
        if (
          typeof navigator !== 'undefined' &&
          !navigator.onLine &&
          desktopMode !== 'standalone-sidecar'
        ) {
          void loadVerifiedIdentityLocked().then(({ identity: verified, pairingVersionRes }) => {
            if (cancelled || reqGen !== identityGenRef.current) return;
            if (!pairingVersionRes.ok) {
              setStatusNotice(pairingVersionRes.error || '配对版本读取失败，请联网重新登录');
              resetIdentityView();
              return;
            }
            const curPairingVer = pairingVersionRes.version;
            if (
              verified &&
              verified.origin === currentOrigin &&
              Boolean(verified.pairingVersion) &&
              Boolean(curPairingVer) &&
              verified.pairingVersion === curPairingVer &&
              hasValidVerificationAfterLogout(verified.verifiedAt)
            ) {
              identityRef.current = verified;
              setIdentity(verified);
              const offlineSnap = loadWidgetSnapshot(verified);
              confirmedSnapshotRef.current = offlineSnap;
              setSnapshot(offlineSnap);
              setPendingCount(loadPendingQueue(verified).length);
              setIsOffline(true);
              return;
            }
            if (verified && (!verified.pairingVersion || !curPairingVer)) {
              setStatusNotice('配对版本缺失或本地存储不可用，请联网重新登录');
            }
            resetIdentityView();
          });
          return;
        }
        resetIdentityView();
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [apiBase, buildApiUrl, conn.serverUrl, conn.token, currentOrigin, desktopMode, desktopReady, resetIdentityView, shouldAttachStandaloneHandshake, standaloneSecret]);

  const executeRemoteOp = useCallback(
    async (op: OfflineQueuedOp, signalOverride?: AbortSignal): Promise<{ ok: boolean; status: number; error?: string }> => {
      const expectedActorUserId = op.expectedActorUserId ?? identityRef.current?.userId;
      const url = buildApiUrl(`/api/actions/${encodeURIComponent(op.actionName)}`);
      const res = await fetch(url, {
        method: 'POST',
        headers: buildHeaders(true, url),
        credentials: desktopMode !== 'standalone-sidecar' && conn.token ? 'omit' : 'same-origin',
        signal: signalOverride ?? widgetAbortRef.current.signal,
        body: JSON.stringify({
          via: 'widget',
          idempotencyKey: op.idempotencyKey,
          ...(expectedActorUserId ? { expectedActorUserId } : {}),
          payload: op.payload,
          ...(op.baseVersion !== undefined ? { baseVersion: op.baseVersion } : {}),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        return { ok: false, status: res.status, error: body?.error };
      }
      return { ok: true, status: res.status };
    },
    [apiBase, buildHeaders, conn.token]
  );

  const loadVoiceStatus = useCallback(async () => {
    if (desktopMode === 'cloud-thin' && (!conn.serverUrl || !conn.token)) return;
    if (desktopMode === 'standalone-sidecar') {
      if (!standaloneSecret || !apiBase) return;
      if (standaloneBootstrapRef.current) {
        await standaloneBootstrapRef.current;
      }
    }
    const seq = ++voiceLoadSeqRef.current;
    const gen = identityGenRef.current;
    try {
      const res = await fetchVoiceStatus({
        baseUrl: apiBase || undefined,
        bearerToken: desktopMode !== 'standalone-sidecar' ? conn.token || undefined : undefined,
      });
      if (gen === identityGenRef.current && seq === voiceLoadSeqRef.current && res?.voice) {
        setVoiceStatus(res.voice);
      }
    } catch {
      // Stay safely unconfigured on error/offline
    }
  }, [apiBase, conn.serverUrl, conn.token, desktopMode, standaloneSecret]);

  const fetchBootstrap = useCallback(async () => {
    const activeId = identityRef.current;
    const gen = identityGenRef.current;
    if (!activeId) return;
    try {
      const bootUrl = buildApiUrl('/api/widget/bootstrap');
      const res = await fetch(bootUrl, {
        headers: buildHeaders(false, bootUrl),
        credentials: desktopMode !== 'standalone-sidecar' && conn.token ? 'omit' : 'same-origin',
        signal: widgetAbortRef.current.signal,
      });
      if (gen !== identityGenRef.current) return;
      if (res.status === 401 || res.status === 403) {
        invalidateWidgetAuthFor(activeId, WIDGET_AUTH_EXPIRED_NOTICE, res.status);
        return;
      }
      if (!res.ok) {
        setIsOffline(true);
        return;
      }
      const data = (await res.json()) as WidgetBootstrapSnapshot & {
        identity?: { origin?: string | null; tenantId?: string; userId?: string };
      };
      if (gen !== identityGenRef.current) return;
      const finalUrlRaw = (res.url || '').trim();
      const finalUrlOrigin = finalUrlRaw ? normalizeHttpOrigin(finalUrlRaw) : null;
      const hasOriginField = Boolean(
        data.identity &&
          Object.prototype.hasOwnProperty.call(data.identity, 'origin') &&
          data.identity.origin !== undefined
      );
      const claimedOrigin =
        hasOriginField && typeof data.identity?.origin === 'string'
          ? normalizeHttpOrigin(data.identity.origin)
          : null;
      const respTenantId = (data.identity?.tenantId || '').trim();
      const respUserId = (data.identity?.userId || '').trim();
      if (
        !finalUrlOrigin ||
        finalUrlOrigin !== activeId.origin ||
        (hasOriginField && (!claimedOrigin || claimedOrigin !== activeId.origin)) ||
        !respTenantId ||
        !respUserId ||
        respTenantId !== activeId.tenantId ||
        respUserId !== activeId.userId
      ) {
        invalidateWidgetAuthFor(activeId, '检测到账号或来源不匹配，已清空旧视图并停止同步');
        return;
      }
      setAuthRequired(false);
      setIsOffline(false);
      const reconciled = await reconcileSnapshotWithQueueLocked(
        data,
        activeId,
        Array.from(inFlightOpsRef.current.values())
      );
      if (gen !== identityGenRef.current) return;
      if (!reconciled.writeResult.ok && reconciled.writeResult.error) {
        setStatusNotice(reconciled.writeResult.error);
      }
      confirmedSnapshotRef.current = reconciled.persistedSnapshot;
      setSnapshot(reconciled.displaySnapshot);
      setPendingCount(reconciled.queue.length);
    } catch {
      if (gen === identityGenRef.current) setIsOffline(true);
    }
  }, [apiBase, buildHeaders, conn.token, today]);

  const syncNow = useCallback(async () => {
    const activeId = identityRef.current;
    const gen = identityGenRef.current;
    if (!activeId) return;
    // Re-verify /api/auth/me triple before replaying offline queue or syncing bootstrap.
    const meUrl = buildApiUrl('/api/auth/me');
    const useToken = desktopMode !== 'standalone-sidecar' && Boolean(conn.token);
    try {
      const meRes = await fetch(meUrl, {
        headers: buildHeaders(false, meUrl),
        credentials: useToken ? 'omit' : 'same-origin',
        signal: widgetAbortRef.current.signal,
      });
      if (gen !== identityGenRef.current) return;
      if (meRes.status === 401 || meRes.status === 403) {
        invalidateWidgetAuthFor(activeId, '登录已过期，请重新登录', meRes.status);
        return;
      }
      if (!meRes.ok) {
        setIsOffline(true);
        return;
      }
      const meData = (await meRes.json()) as {
        actor?: { id?: string; userId?: string; tenantId?: string };
        user?: { id?: string; userId?: string; tenantId?: string };
      };
      if (gen !== identityGenRef.current) return;
      const principal = meData.actor ?? meData.user;
      const uid = String(principal?.userId ?? principal?.id ?? '').trim();
      const tid = String(principal?.tenantId ?? 'default').trim() || 'default';
      if (!uid || uid !== activeId.userId || tid !== activeId.tenantId) {
        invalidateWidgetAuth('检测到账号已切换，已清空旧视图并停止离线回放');
        return;
      }
    } catch {
      if (gen === identityGenRef.current) setIsOffline(true);
      return;
    }

    const reqSignal = widgetAbortRef.current.signal;
    const queued = loadPendingQueue(activeId);
    if (queued.length > 0) {
      const allowAfterAuth = authPauseBypassRef.current;
      authPauseBypassRef.current = false;
      const result = await replayPendingQueue({
        identity: activeId,
        executeOp: (op) => executeRemoteOp(op, reqSignal),
        allowAfterAuth,
        signal: reqSignal,
      });
      if (gen !== identityGenRef.current) return;
      setPendingCount(result.remaining);
      if (result.authPaused) {
        invalidateWidgetAuthFor(activeId, '登录已过期，请重新登录');
        return;
      }
      if (result.storageError) {
        setStatusNotice(result.storageError);
        return;
      }
      if (result.networkError) {
        setIsOffline(true);
        if (result.backoffUntil && result.backoffUntil > Date.now()) {
          setStatusNotice('网络或服务暂不可用，离线队列已退避暂停');
        }
        return;
      }
      if (result.needsAttention > 0) {
        setStatusNotice(`有 ${result.needsAttention} 项离线操作需人工处理（未自动合并）`);
      } else if (result.replayed > 0) {
        setStatusNotice(`已回放同步 ${result.replayed} 项离线操作`);
      }
    }
    await Promise.all([fetchBootstrap(), loadVoiceStatus()]);
  }, [buildApiUrl, buildHeaders, conn.token, desktopMode, executeRemoteOp, fetchBootstrap, loadVoiceStatus]);

  const loadNotificationPrefs = useCallback(async () => {
    try {
      const gen = identityGenRef.current;
      const settingsUrl = buildApiUrl('/api/settings');
      const res = await fetch(settingsUrl, {
        headers: buildHeaders(false, settingsUrl),
        credentials: desktopMode !== 'standalone-sidecar' && conn.token ? 'omit' : 'same-origin',
        signal: widgetAbortRef.current.signal,
      });
      if (!res.ok || gen !== identityGenRef.current) return;
      const data = (await res.json()) as {
        settings?: { desktop_notifications?: Partial<DesktopNotificationPrefs> };
      };
      const raw = data.settings?.desktop_notifications ?? {};
      notifPrefsRef.current = {
        enabled: raw.enabled !== false,
        meetingBefore10m: raw.meetingBefore10m !== false,
        eodReady: raw.eodReady !== false,
      };
    } catch {
      // keep last known prefs / safe defaults
    }
  }, [apiBase, buildHeaders, conn.token]);

  // Initial sync + online/offline event listeners + authenticated SSE live updates
  useEffect(() => {
    if (!desktopReady || !identity) return;
    void syncNow();
    void loadNotificationPrefs();

    const handleOnline = () => {
      setIsOffline(false);
      void syncNow();
    };
    const handleOffline = () => {
      setIsOffline(true);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    let sseClient: { close: () => void } | null = null;
    let initialConnectTimer: ReturnType<typeof setTimeout> | null = null;
    let active = true;
    const browserOnline = typeof navigator === 'undefined' || navigator.onLine;
    // Authenticated streaming SSE: works for browser cookie sessions, standalone sidecar
    // handshake, and Bearer-token cloud-thin pairing.
    const allowStream =
      browserOnline &&
      (desktopMode === 'standalone-sidecar' || Boolean(conn.token) || !isTauriDesktop());

    if (allowStream) {
      const handleSseEvent = (ev: { event: string; data: string }) => {
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          parsed = null;
        }

        if (ev.event === 'mutation') {
          void syncNow();
          const entityType = parsed?.entityType;
          if (entityType === 'settings') {
            void loadNotificationPrefs();
          }
          if (entityType === 'settings' || entityType === 'voice_stt') {
            void loadVoiceStatus();
          }
          return;
        }

        if (ev.event === 'calendar.reminder') {
          const prefs = notifPrefsRef.current;
          if (!prefs.enabled || !prefs.meetingBefore10m) return;
          const summaryZh = typeof parsed?.summaryZh === 'string' ? parsed.summaryZh : '';
          const title = typeof parsed?.title === 'string' ? parsed.title : '';
          const minutes =
            typeof parsed?.minutesBefore === 'number' ? parsed.minutesBefore : 10;
          const msg =
            summaryZh || (title ? `${minutes} 分钟后开始：${title}` : '即将有日程开始');
          void sendDesktopNotification('日程即将开始', msg);
          return;
        }

        // EOD desktop reminder is owned by the main window (App.tsx) so it can
        // check summary open/committed state and avoid duplicate notifications.

        if (ev.event === 'patrol.morning_ready') {
          const prefs = notifPrefsRef.current;
          if (!prefs.enabled) return;
          const summaryZh = typeof parsed?.summaryZh === 'string' ? parsed.summaryZh : '';
          void sendDesktopNotification(
            '早间巡检已就绪',
            summaryZh || '早间巡检已生成今日建议'
          );
        }
      };

      // Defer opening the long-lived stream one short beat so the initial
      // bootstrap/settings burst settles before the persistent connection opens.
      initialConnectTimer = setTimeout(() => {
        initialConnectTimer = null;
        if (!active) return;
        const streamUrl = buildApiUrl('/api/stream');
        if (desktopMode === 'standalone-sidecar' && !apiBase) return;
        const useToken = desktopMode !== 'standalone-sidecar' && Boolean(conn.token);
        sseClient = createAuthSseClient({
          url: streamUrl,
          credentials: desktopMode !== 'standalone-sidecar' && conn.serverUrl ? 'omit' : 'same-origin',
          getHeaders: () => ({
            ...(useToken ? { Authorization: `Bearer ${conn.token}` } : {}),
            ...(shouldAttachStandaloneHandshake(streamUrl)
              ? { 'X-Workbench-Standalone': standaloneSecret! }
              : {}),
          }),
          onEvent: handleSseEvent,
          onAuthError: (status) =>
            invalidateWidgetAuthFor(identityRef.current, WIDGET_AUTH_EXPIRED_NOTICE, status),
        });
      }, 600);
    }

    return () => {
      active = false;
      if (initialConnectTimer !== null) {
        clearTimeout(initialConnectTimer);
        initialConnectTimer = null;
      }
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      sseClient?.close();
    };
  }, [
    apiBase,
    conn.serverUrl,
    conn.token,
    desktopMode,
    desktopReady,
    identity,
    loadNotificationPrefs,
    loadVoiceStatus,
    standaloneSecret,
    syncNow,
  ]);

  // Dispatch write operation with transparent offline queueing & optimistic UI update.
  // Returns true when the write succeeded or was safely queued offline; false when rejected (4xx).
  const dispatchWidgetOp = async (
    actionName: OfflineQueuedOp['actionName'],
    payload: Record<string, unknown>,
    baseVersion?: number
  ): Promise<boolean> => {
    const activeId = identityRef.current;
    if (!activeId) {
      setStatusNotice('身份尚未确认，请先完成登录');
      return false;
    }
    const startGen = identityGenRef.current;
    const reqSignal = widgetAbortRef.current.signal;
    const startKey = normalizePartitionKey(activeId);
    const isWriteScopeCurrent = () =>
      startGen === identityGenRef.current &&
      identityRef.current !== null &&
      normalizePartitionKey(identityRef.current) === startKey;
    const op: OfflineQueuedOp = {
      idempotencyKey: makeIdempotencyKey('wop'),
      actionName,
      payload,
      baseVersion,
      queuedAt: new Date().toISOString(),
      expectedActorUserId: activeId.userId,
    };

    // Track optimistic op individually so failing an older op NEVER wipes a newer op.
    const priorSnapshot = confirmedSnapshotRef.current ?? snapshot;
    inFlightOpsRef.current.set(op.idempotencyKey, op);
    if (priorSnapshot) {
      rebuildDisplayedSnapshot(priorSnapshot);
    }

    const rollbackOptimistic = () => {
      inFlightOpsRef.current.delete(op.idempotencyKey);
      if (!isWriteScopeCurrent()) return;
      rebuildDisplayedSnapshot();
    };

    const enqueueWithCheck = async (): Promise<boolean> => {
      if (!isWriteScopeCurrent()) {
        inFlightOpsRef.current.delete(op.idempotencyKey);
        return false;
      }
      const { queue, writeResult, snapshot: persistedSnap, snapshotWriteResult } =
        await enqueueOfflineOpLocked(op, activeId, confirmedSnapshotRef.current ?? priorSnapshot);
      if (!isWriteScopeCurrent()) {
        inFlightOpsRef.current.delete(op.idempotencyKey);
        return false;
      }
      if (!writeResult.ok) {
        rollbackOptimistic();
        setStatusNotice(writeResult.error || '本地存储写入失败，本次操作未保存，请重试');
        return false;
      }
      inFlightOpsRef.current.delete(op.idempotencyKey);
      if (snapshotWriteResult && !snapshotWriteResult.ok && snapshotWriteResult.error) {
        setStatusNotice(snapshotWriteResult.error);
      }
      if (persistedSnap) {
        confirmedSnapshotRef.current = persistedSnap;
        rebuildDisplayedSnapshot(persistedSnap);
      }
      setPendingCount(queue.length);
      setIsOffline(true);
      return true;
    };

    if (isOffline || !navigator.onLine) {
      return enqueueWithCheck();
    }

    try {
      const res = await executeRemoteOp(op, reqSignal);
      if (!isWriteScopeCurrent()) return false;
      if (res.ok) {
        inFlightOpsRef.current.delete(op.idempotencyKey);
        setIsOffline(false);
        await fetchBootstrap();
        return true;
      }
      if (res.status === 409) {
        setStatusNotice('检测到云端更新，已自动刷新最新数据');
        rollbackOptimistic();
        await fetchBootstrap();
        return false;
      }
      if (res.status >= 500 || res.status === 429) {
        return enqueueWithCheck();
      }
      if (res.status === 401 || res.status === 403) {
        inFlightOpsRef.current.delete(op.idempotencyKey);
        invalidateWidgetAuthFor(
          activeId,
          res.status === 401 ? WIDGET_AUTH_EXPIRED_NOTICE : WIDGET_FORBIDDEN_NOTICE,
          res.status
        );
        return false;
      }
      setStatusNotice(WIDGET_SAVE_FAILED_NOTICE);
      rollbackOptimistic();
      return false;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        if (isWriteScopeCurrent()) rollbackOptimistic();
        return false;
      }
      if (!isWriteScopeCurrent()) return false;
      return enqueueWithCheck();
    }
  };

  const nlPreview = useMemo(() => {
    if (!quickInput.trim()) return null;
    return parseNaturalLanguageSchedule(quickInput.trim(), new Date());
  }, [quickInput]);

  const submitQuickValue = async (rawValue: string) => {
    const trimmed = rawValue.trim();
    if (!trimmed) return;
    if (quickKind === 'capture') {
      const ok = await dispatchWidgetOp('capture.create', {
        content: trimmed,
        source: 'widget',
      });
      if (ok) {
        setQuickInput('');
        setStatusNotice('已存入闪念');
      }
      return;
    }
    const parsed = parseNaturalLanguageSchedule(trimmed, new Date());
    const asEvent =
      quickKind === 'event' ||
      (quickKind === 'auto' && Boolean(parsed && !parsed.allDay && parsed.startTime));

    let ok = false;
    if (asEvent && parsed) {
      ok = await dispatchWidgetOp('event.create', {
        title: parsed.title,
        startDate: parsed.startDate,
        endDate: parsed.endDate,
        startTime: parsed.startTime,
        endTime: parsed.endTime,
        allDay: parsed.allDay,
        rrule: parsed.rrule,
      });
    } else {
      ok = await dispatchWidgetOp('task.create', {
        title: parsed?.title || trimmed,
        dueDate: parsed?.startDate || snapshot?.today || today,
        priority: '中',
      });
    }
    if (ok) {
      setQuickInput('');
      setQuickAddOpen(false);
    }
  };

  const handleTogglePin = async () => {
    const next = !pinned;
    setPinned(next);
    await invokeTauri('set_widget_pinned', { pinned: next });
  };

  const handleToggleCollapse = useCallback(async (nextCollapsed: boolean) => {
    setCollapsed(nextCollapsed);
    try {
      localStorage.setItem(WIDGET_COLLAPSED_KEY, nextCollapsed ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    await invokeTauri('set_widget_collapsed', { collapsed: nextCollapsed });
  }, []);

  // Load BYOK voice status so WidgetView obeys the exact same unconfigured-grey gate
  useEffect(() => {
    if (!desktopReady) return;
    if (desktopMode === 'cloud-thin' && (!conn.serverUrl || !conn.token)) return;
    void loadVoiceStatus();
  }, [conn.serverUrl, conn.token, desktopMode, desktopReady, loadVoiceStatus]);

  // P2-1: once STT becomes enabled (SSE refresh / manual reload), drop the stale unconfigured notice.
  useEffect(() => {
    if (!voiceStatus.enabled) return;
    setStatusNotice((prev) =>
      transitionVoiceUnconfiguredNotice(prev, { type: 'voice_status', voiceStatus })
    );
  }, [voiceStatus]);

  const handleVoiceUnconfiguredClick = useCallback(() => {
    setStatusNotice((prev) =>
      transitionVoiceUnconfiguredNotice(prev, { type: 'gray_voice_click' })
    );
  }, []);
  const handleVoiceRecordingStart = useCallback(() => {
    setStatusNotice((prev) =>
      transitionVoiceUnconfiguredNotice(prev, { type: 'recording_start' })
    );
  }, []);
  const handleVoiceTranscriptSuccess = useCallback(() => {
    setStatusNotice((prev) =>
      transitionVoiceUnconfiguredNotice(prev, { type: 'transcript_success' })
    );
  }, []);

  // W6: Global Alt+Shift+V hotkey handler — expand orb first (right-edge anchored), open capture input, auto-record if STT enabled
  useEffect(() => {
    if (!desktopShell) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void listenTauriEvent('wb://quick-voice-capture', () => {
      if (collapsedRef.current) {
        void handleToggleCollapse(false);
      }
      if (!voiceStatusRef.current.configured || !voiceStatusRef.current.enabled) {
        void loadVoiceStatus();
      }
      setQuickKind('capture');
      setQuickAddOpen(true);
      window.setTimeout(() => {
        quickInputRef.current?.focus();
        const st = voiceStatusRef.current;
        if (st.configured && st.enabled) {
          setStatusNotice((prev) =>
            transitionVoiceUnconfiguredNotice(prev, { type: 'voice_status', voiceStatus: st })
          );
          setVoiceAutoStartSignal((n) => n + 1);
        } else {
          setStatusNotice((prev) =>
            transitionVoiceUnconfiguredNotice(prev, {
              type: 'quick_voice_hotkey',
              voiceStatus: st,
            })
          );
        }
      }, 90);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [desktopShell, handleToggleCollapse, loadVoiceStatus]);

  const handleOpenMainWorkbench = useCallback(async () => {
    const base =
      desktopMode === 'standalone-sidecar'
        ? standaloneUrl || undefined
        : conn.serverUrl || standaloneUrl || undefined;
    const target = base ? `${base.replace(/\/+$/, '')}/` : undefined;
    await openMainWorkbenchTarget(target);
  }, [conn.serverUrl, desktopMode, standaloneUrl]);

  const handleOpenWorkbench = async (view?: 'tasks' | 'calendar') => {
    const path = view === 'tasks' ? '/tasks' : view === 'calendar' ? '/calendar' : '/';
    if (view && desktopShell && desktopMode === 'standalone-sidecar') {
      try {
        window.localStorage.setItem('wb_widget_nav_view', view);
      } catch {
        // ignore storage errors
      }
    }
    const base =
      desktopMode === 'standalone-sidecar'
        ? standaloneUrl || undefined
        : conn.serverUrl || standaloneUrl || undefined;
    const target = base ? `${base.replace(/\/+$/, '')}${path}` : undefined;
    const handled = await openDesktopMainWindow(target);
    if (!handled) {
      window.open(target ?? path, '_blank');
    }
  };

  const weeklyTodoGroups = useMemo(
    () =>
      buildWidgetWeeklyTodoGroups(snapshot?.weekTasks ?? [], snapshot?.today ?? today, {
        weekStart: snapshot?.weekStart ?? null,
        weekEnd: snapshot?.weekEnd ?? null,
      }),
    [snapshot?.weekTasks, snapshot?.today, snapshot?.weekStart, snapshot?.weekEnd, today]
  );
  const weekProgress = summarizeWidgetWeekProgress(weeklyTodoGroups, snapshot?.stats.doneCount ?? 0);

  const todayScheduleItems = useMemo(
    () =>
      sortTodayTimeline([
        ...(snapshot?.todayEvents ?? []),
        ...(snapshot?.todayTaskBlocks ?? []),
      ]),
    [snapshot?.todayEvents, snapshot?.todayTaskBlocks]
  );
  const refToday = snapshot?.today ?? today;
  const nowMin = (() => {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  })();
  const currentEventId = useMemo(
    () => findCurrentTimelineEventId(todayScheduleItems, refToday, nowMin),
    [todayScheduleItems, refToday, nowMin]
  );
  const workSchedule = useMemo(
    () => normalizeWorkSchedulePrefs(snapshot?.workSchedule),
    [snapshot?.workSchedule]
  );
  const freeSlots = useMemo(
    () => computeFreeSlots(todayScheduleItems, refToday, workSchedule),
    [todayScheduleItems, refToday, workSchedule]
  );

  // Collapsed 52x52 Floating Orb (default right-edge state on desktop)
  if (collapsed) {
    const openCnt = snapshot?.stats.openWeekCount ?? 0;
    return (
      <div
        className={`widget-viewport ${desktopShell ? 'is-desktop-transparent' : 'is-browser-preview'} is-collapsed`}
        data-desktop-mode={desktopMode}
      >
        <div className="widget-orb-wrap">
          <button
            type="button"
            className="widget-orb-btn"
            aria-label="展开桌面悬浮待办"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              orbPointerDownRef.current = { x: e.screenX, y: e.screenY, dragged: false };
            }}
            onPointerMove={(e) => {
              const start = orbPointerDownRef.current;
              if (!start || start.dragged || (e.buttons & 1) !== 1) return;
              if (Math.hypot(e.screenX - start.x, e.screenY - start.y) > 5) {
                start.dragged = true;
                void invokeTauri('start_widget_drag');
              }
            }}
            onPointerCancel={() => {
              orbPointerDownRef.current = null;
            }}
            onDoubleClick={() => {
              if (authRequired) {
                void handleOpenMainWorkbench();
              }
            }}
            onClick={(e) => {
              const start = orbPointerDownRef.current;
              orbPointerDownRef.current = null;
              if (start && (start.dragged || Math.hypot(e.screenX - start.x, e.screenY - start.y) > 5)) {
                return;
              }
              if (authRequired) {
                void handleOpenMainWorkbench();
                return;
              }
              void handleToggleCollapse(false);
            }}
          >
            <BrandLogoIcon size={22} />
            {openCnt > 0 ? <span className="widget-orb-badge tabular-nums">{openCnt}</span> : null}
          </button>
        </div>
      </div>
    );
  }

  const syncedTimeLabel = snapshot?.syncedAt ? snapshot.syncedAt.slice(11, 16) : '--:--';

  return (
    <div
      className={`widget-viewport ${desktopShell ? 'is-desktop-transparent' : 'is-browser-preview'}`}
      data-desktop-mode={desktopMode}
    >
      <section className="widget-card" aria-label="桌面悬浮待办">
        {/* Header */}
        <header className="widget-head" data-tauri-drag-region>
          <div className="widget-head-left" data-tauri-drag-region>
            <div
              className="widget-mode-tabs"
              role="tablist"
              aria-label="悬浮窗视图切换"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'tasks'}
                className={`widget-mode-btn${tab === 'tasks' ? ' active' : ''}`}
                onClick={() => setTab('tasks')}
              >
                本周待办
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'schedule'}
                className={`widget-mode-btn${tab === 'schedule' ? ' active' : ''}`}
                onClick={() => setTab('schedule')}
              >
                今日日程
              </button>
            </div>
            <div className="widget-date-sub tabular-nums">
              {formatTodayLabel(snapshot?.today ?? today)}
            </div>
          </div>

          <div className="widget-head-actions">
            <button
              type="button"
              className="widget-circle-btn"
              aria-label="快速录入待办或日程"
              onClick={() => setQuickAddOpen((v) => !v)}
            >
              +
            </button>
            <button
              type="button"
              className={`widget-circle-btn${pinned ? ' is-pinned' : ''}`}
              aria-label={pinned ? '取消置顶' : '图钉置顶'}
              onClick={() => void handleTogglePin()}
            >
              <PinIcon />
            </button>
            <button
              type="button"
              className="widget-circle-btn"
              aria-label="立即同步刷新"
              onClick={() => void syncNow()}
            >
              ↻
            </button>
            <button
              type="button"
              className="widget-circle-btn"
              aria-label="收起为悬浮球"
              onClick={() => void handleToggleCollapse(true)}
            >
              ✕
            </button>
          </div>
        </header>

        {statusNotice ? (
          <div className="widget-progress-wrap">
            <div className="widget-progress-meta">
              <span className="pill pill-blue">{statusNotice}</span>
            </div>
          </div>
        ) : null}

        {/* Collapsible NL Quick Input */}
        {quickAddOpen ? (
          <div className="widget-quick-bar">
            <form
              className="widget-quick-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitQuickValue(quickInput);
              }}
            >
              <VoiceInputRow
                inputRef={quickInputRef}
                className="input-sm"
                value={quickInput}
                onChange={setQuickInput}
                voiceMode="capture"
                voiceStatus={voiceStatus}
                baseUrl={apiBase || undefined}
                bearerToken={desktopMode !== 'standalone-sidecar' ? conn.token || undefined : undefined}
                autoStartSignal={voiceAutoStartSignal}
                onAutoSubmit={(nextVal) => void submitQuickValue(nextVal)}
                onRecordingStart={handleVoiceRecordingStart}
                onTranscriptSuccess={handleVoiceTranscriptSuccess}
                onUnconfiguredClick={handleVoiceUnconfiguredClick}
                onNavigateSettings={() => void handleOpenWorkbench()}
                placeholder={
                  quickKind === 'capture'
                    ? '随手记一句话，回车入箱…'
                    : '输入待办，或「明天14:00评审会」…'
                }
                aria-label="悬浮窗自然语言快录"
                autoFocus
              />
              <button type="submit" className="btn btn-primary btn-sm">
                {quickKind === 'capture' ? '入箱' : '添加'}
              </button>
            </form>
            <div className="widget-quick-preview">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() =>
                  setQuickKind((k) =>
                    k === 'capture' ? 'task' : k === 'task' ? 'event' : 'capture'
                  )
                }
              >
                {quickKind === 'capture'
                  ? '存入闪念 ⇄'
                  : quickKind === 'event' ||
                      (quickKind === 'auto' && nlPreview && !nlPreview.allDay && nlPreview.startTime)
                    ? '记为日程 ⇄'
                    : '记为待办 ⇄'}
              </button>
              {quickKind !== 'capture' && nlPreview ? (
                <>
                  <span className="pill tabular-nums">{nlPreview.startDate}</span>
                  {!nlPreview.allDay && nlPreview.startTime ? (
                    <span className="pill pill-blue tabular-nums">{nlPreview.startTime}</span>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Auth / Cloud Connection Setup */}
        {desktopShell && !desktopModeConfirmed ? (
          <div className="widget-connect-box" role="alert">
            <strong>桌面模式未确认</strong>
            <p className="muted small">
              {desktopModeError || '正在确认桌面运行模式…'}
            </p>
            {desktopModeError ? (
              <div className="toolbar">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    setDesktopModeError('');
                    setDesktopModeRetryTick((n) => n + 1);
                  }}
                >
                  重试
                </button>
              </div>
            ) : null}
          </div>
        ) : authRequired ? (
          <WidgetUnconnectedGuide
            standalone={desktopMode === 'standalone-sidecar'}
            onOpenMainWorkbench={() => void handleOpenMainWorkbench()}
          />
        ) : showConnectForm && desktopMode !== 'standalone-sidecar' ? (
          <CloudPairingGuide
            variant="widget"
            initialServerUrl={conn.serverUrl}
            initialToken={conn.token}
            useCredentialStore={desktopMode === 'cloud-thin'}
            onPaired={(nextCfg, user) => {
              identityGenRef.current += 1;
              resetIdentityView();
              confirmedSnapshotRef.current = null;
              inFlightOpsRef.current.clear();
              setStatusNotice(`已连接到 ${user.displayName || user.username}（${user.username}）`);
              setConn(nextCfg);
              setShowConnectForm(false);
              setAuthRequired(false);
            }}
            onCancel={() => {
              if (conn.serverUrl || conn.token) setShowConnectForm(false);
            }}
            onUnpair={() => {
              identityGenRef.current += 1;
              resetIdentityView();
              confirmedSnapshotRef.current = null;
              inFlightOpsRef.current.clear();
              setStatusNotice('已解除本机配对，云端账号和数据不受影响');
              setConn({ serverUrl: '', token: '' });
              setAuthRequired(true);
              setShowConnectForm(false);
            }}
          />
        ) : (
          /* Scrollable Body */
          <div className="widget-body">
            {tab === 'tasks' ? (
              <section className="widget-section" aria-label="本周待办">
                <div className="widget-section-head">
                  <span className="widget-progress-meta tabular-nums" data-widget-week-progress>{weekProgress.label}</span>
                  <button
                    type="button"
                    className="widget-link-btn"
                    onClick={() => void handleOpenWorkbench('tasks')}
                  >
                    更多任务 →
                  </button>
                </div>
                {weeklyTodoGroups.length === 0 ? (
                  <div className="empty-state">本周没有待办任务</div>
                ) : (
                  weeklyTodoGroups.map((grp) => (
                    <div key={grp.key} className="section-stack">
                      <div
                        className={`widget-group-label tabular-nums${grp.isOverdue ? ' is-overdue' : ''}`}
                      >
                        <span className="widget-group-dot" />
                        <span>{grp.label}</span>
                        {grp.dateLabel ? (
                          <span className="widget-group-date tabular-nums">{grp.dateLabel}</span>
                        ) : null}
                        <span className="widget-group-sep" aria-hidden="true">·</span>
                        <span className="widget-group-count">{grp.items.length}</span>
                      </div>
                      <div className="widget-item-list">
                        {grp.items.map((t) => {
                          const projName = t.project_id
                            ? snapshot?.projectNameMap[t.project_id] ?? ''
                            : '';
                          const cd = computeCriticalDate(t);
                          const pinnedToday = t.pinned_top3_date === refToday;
                          return (
                            <div
                              key={t.id}
                              className={`widget-task-card${pinnedToday ? ' is-pinned' : ''}`}
                              data-widget-task-id={t.id}
                            >
                              <button
                                type="button"
                                className={`task-check-btn${t.status === 'done' ? ' checked' : ''}`}
                                aria-label={`完成待办：${t.title}`}
                                onClick={() =>
                                  void dispatchWidgetOp('task.toggle_done', { id: t.id }, t.version)
                                }
                              >
                                {t.status === 'done' ? '✓' : ''}
                              </button>
                              <div className="widget-task-main">
                                <div className="widget-task-title">{t.title}</div>
                                <div className="widget-task-sub">
                                  {projName ? `${projName} · ` : ''}
                                  {pinnedToday ? '今日重点 · ' : ''}
                                  {t.priority}
                                </div>
                              </div>
                              <span className="widget-task-date tabular-nums">
                                {pinnedToday && !cd ? '今天' : formatMonthDay(cd)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))
                )}
              </section>
            ) : (
              <section className="widget-section" aria-label="今日日程">
                <div className="widget-section-head is-end">
                  <button
                    type="button"
                    className="widget-link-btn"
                    onClick={() => void handleOpenWorkbench('calendar')}
                  >
                    查看完整日历 →
                  </button>
                </div>
                <div className="timeline widget-timeline">
                  {todayScheduleItems.length === 0 ? (
                    <div className="empty-state">今天没有已安排的日程</div>
                  ) : (
                    todayScheduleItems.map((item) => {
                      const projName = item.projectId
                        ? snapshot?.projectNameMap[item.projectId] ?? ''
                        : '';
                      const isCurrent = currentEventId === item.id;
                      const isPast = isTimelineEventPast(item, refToday, nowMin, isCurrent);
                      return (
                        <div
                          key={item.id}
                          className={`timeline-item${isCurrent ? ' is-current' : isPast ? ' is-past' : ''}`}
                        >
                          <div className="timeline-time tabular-nums">
                            {item.allDay ? '全天' : item.startTime || '全天'}
                          </div>
                          <div className="timeline-axis" aria-hidden="true">
                            <span className="timeline-dot" />
                          </div>
                          <div className="timeline-body">
                            <div className="timeline-title">{item.title || '未命名日程'}</div>
                            <div className="timeline-meta">
                              {formatTimelineMeta(item, projName)}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
                <div className="free-slots widget-free-slots tabular-nums">
                  <span className="muted">空闲时段</span>
                  <span>{freeSlots.length > 0 ? freeSlots.join('、') : '无完整空档'}</span>
                </div>
              </section>
            )}
          </div>
        )}

        {/* Footer */}
        <footer className="widget-foot">
          <div
            className="widget-sync-info tabular-nums"
            role="status"
            onClick={() => setShowConnectForm((v) => !v)}
          >
            <span className={`status-dot ${isOffline || pendingCount > 0 ? 'amber' : 'online'}`} />
            <span>
              {isOffline || pendingCount > 0
                ? `离线缓存 · 待同步 ${pendingCount} 项`
                : `实时同步 · ${syncedTimeLabel}`}
            </span>
          </div>
          <button
            type="button"
            className="widget-open-btn"
            onClick={() => void handleOpenWorkbench()}
          >
            打开工作台
          </button>
        </footer>
      </section>
    </div>
  );
}
