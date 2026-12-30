/**
 * Safe Tauri v2 IPC wrapper for the Personal Workbench desktop shell.
 * Works identically in plain browsers (returns web fallbacks) and in both
 * desktop editions (cloud-thin and standalone-sidecar).
 */

export type DesktopMode = 'web' | 'cloud-thin' | 'standalone-sidecar';

export interface DesktopModeInfo {
  mode: DesktopMode;
  standaloneUrl: string | null;
  handshakeSecret: string | null;
}

declare global {
  interface Window {
    __TAURI__?: {
      core?: {
        invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
      };
      event?: {
        listen: <T = unknown>(
          event: string,
          handler: (event: { payload: T }) => void
        ) => Promise<() => void>;
      };
    };
  }
}

const WEB_MODE_INFO: DesktopModeInfo = {
  mode: 'web',
  standaloneUrl: null,
  handshakeSecret: null,
};

let cachedDesktopModeInfo: DesktopModeInfo | null = null;
let pendingDesktopModeOutcome: Promise<DesktopModeResolveOutcome> | null = null;

export type DesktopModeResolveOutcome =
  | { ok: true; info: DesktopModeInfo }
  | { ok: false; error: string };

export function isTauriDesktop(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.__TAURI__?.core?.invoke === 'function'
  );
}

export async function invokeTauri<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T | null> {
  if (!isTauriDesktop()) return null;
  try {
    const fn = window.__TAURI__?.core?.invoke;
    if (typeof fn !== 'function') return null;
    return await fn<T>(cmd, args);
  } catch {
    return null;
  }
}

export async function listenTauriEvent<T = unknown>(
  eventName: string,
  handler: (payload: T) => void
): Promise<() => void> {
  const listenFn =
    typeof window !== 'undefined' ? window.__TAURI__?.event?.listen : undefined;
  if (typeof listenFn !== 'function') {
    return () => {};
  }
  try {
    return await listenFn<T>(eventName, (ev) => handler(ev.payload));
  } catch {
    return () => {};
  }
}

function parseMode(raw: unknown): DesktopMode | null {
  if (raw === 'standalone-sidecar' || raw === 'cloud-thin' || raw === 'web') {
    return raw;
  }
  return null;
}

function parseModeInfo(raw: unknown): DesktopModeInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const mode = parseMode(rec.mode);
  if (!mode) return null;
  const standaloneUrlRaw = rec.standaloneUrl ?? rec.standalone_url;
  const handshakeSecretRaw = rec.handshakeSecret ?? rec.handshake_secret;
  const standaloneUrl =
    typeof standaloneUrlRaw === 'string' && standaloneUrlRaw.trim()
      ? standaloneUrlRaw.trim()
      : null;
  const handshakeSecret =
    typeof handshakeSecretRaw === 'string' && handshakeSecretRaw.trim()
      ? handshakeSecretRaw.trim()
      : null;
  return { mode, standaloneUrl, handshakeSecret };
}

async function queryDesktopMode(fn: TauriInvokeFn): Promise<DesktopModeResolveOutcome> {
  try {
    const info = parseModeInfo(await fn<unknown>('get_desktop_mode'));
    return info ? { ok: true, info } : { ok: false, error: '桌面模式识别异常，请重试' };
  } catch {
    return { ok: false, error: '桌面模式识别失败，请重试' };
  }
}

export async function resolveDesktopModeInfo(
  invokeFn?: TauriInvokeFn
): Promise<DesktopModeResolveOutcome> {
  if (invokeFn) return queryDesktopMode(invokeFn);
  if (cachedDesktopModeInfo) return { ok: true, info: cachedDesktopModeInfo };
  if (!isTauriDesktop()) return { ok: true, info: WEB_MODE_INFO };
  if (!pendingDesktopModeOutcome) {
    pendingDesktopModeOutcome = (async (): Promise<DesktopModeResolveOutcome> => {
      const fn = window.__TAURI__?.core?.invoke;
      if (typeof fn !== 'function') return { ok: false, error: '桌面模式通道不可用，请重试' };
      const res = await queryDesktopMode(fn);
      if (res.ok && res.info.mode === 'web') return { ok: false, error: '桌面模式识别异常，请重试' };
      if (res.ok) cachedDesktopModeInfo = res.info;
      return res;
    })().finally(() => {
      pendingDesktopModeOutcome = null;
    });
  }
  return pendingDesktopModeOutcome!;
}

/**
 * Returns cached desktop mode info. In Tauri, queries `get_desktop_mode` once;
 * in a normal browser always resolves to `{ mode: 'web', ... }`.
 */
export async function getDesktopModeInfo(): Promise<DesktopModeInfo> {
  const res = await resolveDesktopModeInfo();
  return res.ok ? res.info : WEB_MODE_INFO;
}

/**
 * Opens the full Workbench window in the desktop shell, optionally navigating
 * to the paired cloud server URL. Returns false in plain browser mode so
 * callers can fall back to `window.open`.
 */
export async function openDesktopMainWindow(serverUrl?: string): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  await invokeTauri('open_main_window', {
    serverUrl: serverUrl?.trim() || null,
  });
  return true;
}

export interface DesktopNotificationResult {
  ok: boolean;
  error?: string;
}

/**
 * Sends a native OS "light" notification and reports the exact outcome/error.
 * Always fails softly in plain browsers (no Tauri runtime).
 */
export async function sendDesktopNotificationWithResult(
  title: string,
  body: string
): Promise<DesktopNotificationResult> {
  if (!isTauriDesktop()) {
    return { ok: false, error: '仅桌面客户端支持系统通知' };
  }
  const fn = window.__TAURI__?.core?.invoke;
  if (typeof fn !== 'function') {
    return { ok: false, error: '桌面通知通道不可用' };
  }
  try {
    await fn('send_desktop_notification', { title, body });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error && err.message ? err.message : String(err || '发送失败'),
    };
  }
}

/**
 * Sends a native OS "light" notification via Tauri. Returns true only when the
 * IPC invocation succeeds; returns false in browsers or on IPC failure.
 */
export async function sendDesktopNotification(title: string, body: string): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  const result = await sendDesktopNotificationWithResult(title, body);
  return result.ok;
}

/**
 * Sends the off-work reminder through the dedicated desktop contract
 * (`send_shutdown_reminder`): native toast + `desktop-shutdown-reminder` event.
 * `focusMain` defaults to false so the reminder never steals focus.
 */
export async function sendShutdownReminderWithResult(
  title: string,
  body: string,
  focusMain = false
): Promise<DesktopNotificationResult> {
  if (!isTauriDesktop()) {
    return { ok: false, error: '仅桌面客户端支持系统通知' };
  }
  const fn = window.__TAURI__?.core?.invoke;
  if (typeof fn !== 'function') {
    return { ok: false, error: '桌面通知通道不可用' };
  }
  try {
    await fn('send_shutdown_reminder', { title, body, focusMain });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error && err.message ? err.message : String(err || '发送失败'),
    };
  }
}

export interface SidecarHealthResult {
  alive: boolean;
  port: number | null;
  pid: number | null;
  jobBound: boolean | null;
  shuttingDown: boolean;
}

export type SidecarPhase =
  | 'unknown'
  | 'running'
  | 'stopped'
  | 'check_failed'
  | 'restarting'
  | 'restart_failed';

export interface SidecarStatusState {
  phase: SidecarPhase;
  error: string | null;
}

export type SidecarStatusEvent =
  | { type: 'sse_connected' }
  | { type: 'health_checked'; alive: boolean }
  | { type: 'health_check_failed'; error?: string }
  | { type: 'restart_started' }
  | { type: 'restart_succeeded' }
  | { type: 'restart_failed'; error?: string };

export function initialSidecarStatusState(): SidecarStatusState {
  return { phase: 'unknown', error: null };
}

export function transitionSidecarStatus(
  state: SidecarStatusState,
  event: SidecarStatusEvent
): SidecarStatusState {
  switch (event.type) {
    case 'sse_connected':
    case 'restart_succeeded':
      return { phase: 'running', error: null };
    case 'health_checked':
      if (event.alive) return { phase: 'running', error: null };
      if (state.phase === 'restarting') return state;
      return { phase: 'stopped', error: null };
    case 'health_check_failed':
      if (state.phase === 'restarting') return state;
      return { phase: 'check_failed', error: '本地服务状态检查失败，请重试' };
    case 'restart_started':
      return { phase: 'restarting', error: null };
    case 'restart_failed':
      return { phase: 'restart_failed', error: '本地服务重启失败，请重试' };
  }
}

function normalizeSidecarHealth(raw: unknown): SidecarHealthResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.alive !== 'boolean') return null;
  if (r.shuttingDown !== undefined && typeof r.shuttingDown !== 'boolean') return null;
  return {
    alive: r.alive,
    port: typeof r.port === 'number' ? r.port : null,
    pid: typeof r.pid === 'number' ? r.pid : null,
    jobBound: typeof r.jobBound === 'boolean' ? r.jobBound : null,
    shuttingDown: r.shuttingDown === true,
  };
}

export type SidecarHealthCheckOutcome = { ok: true; status: SidecarHealthResult } | { ok: false; error: string };
export type SidecarRestartOutcome = { ok: true; status: SidecarHealthResult } | { ok: false; error: string; status?: SidecarHealthResult | null };

export async function checkSidecarHealth(): Promise<SidecarHealthCheckOutcome> {
  const fn = isTauriDesktop() ? window.__TAURI__?.core?.invoke : undefined;
  if (typeof fn !== 'function') return { ok: false, error: '本地服务状态检查通道不可用' };
  try {
    const status = normalizeSidecarHealth(await fn('check_sidecar_health'));
    if (!status) return { ok: false, error: '本地服务状态检查异常，请重试' };
    return { ok: true, status };
  } catch {
    return { ok: false, error: '本地服务状态检查失败，请重试' };
  }
}

export async function restartSidecar(): Promise<SidecarRestartOutcome> {
  const fn = isTauriDesktop() ? window.__TAURI__?.core?.invoke : undefined;
  if (typeof fn !== 'function') return { ok: false, error: '本地服务控制通道不可用' };
  try {
    const status = normalizeSidecarHealth(await fn('restart_sidecar'));
    if (!status || status.alive !== true) {
      return { ok: false, error: '本地服务重启后未恢复运行，请重试', status };
    }
    return { ok: true, status };
  } catch {
    return { ok: false, error: '本地服务重启失败，请重试' };
  }
}

export type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
export type PickLocalAgentProgramOutcome =
  | { status: 'picked'; displayName: string }
  | { status: 'cancelled' }
  | { status: 'error'; error: string };
export type DesktopVoidOutcome = { ok: true } | { ok: false; error: string };
export type PairingTokenLoadOutcome = { ok: true; token: string | null } | { ok: false; error: string };

const getInvoke = (fn?: TauriInvokeFn) => fn ?? (isTauriDesktop() ? window.__TAURI__?.core?.invoke : undefined);
const errText = (err: unknown, fallback: string) =>
  (err instanceof Error ? err.message : typeof err === 'string' ? err : '').trim() || fallback;

async function invokeVoid(cmd: string, args: Record<string, unknown> | undefined, unavail: string, fail: string, fn?: TauriInvokeFn): Promise<DesktopVoidOutcome> {
  const inv = getInvoke(fn);
  if (typeof inv !== 'function') return { ok: false, error: unavail };
  try {
    await inv(cmd, args);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errText(err, fail) };
  }
}

export async function pickLocalAgentProgram(driverId: string, invokeFn?: TauriInvokeFn): Promise<PickLocalAgentProgramOutcome> {
  const inv = getInvoke(invokeFn);
  if (typeof inv !== 'function') return { status: 'error', error: '仅单机桌面版支持选择本机程序' };
  try {
    const raw = await inv<unknown>('pick_local_agent_program', { driverId });
    if (raw === null || raw === undefined) return { status: 'cancelled' };
    const name = typeof raw === 'object' && typeof (raw as Record<string, unknown>).displayName === 'string'
      ? ((raw as Record<string, unknown>).displayName as string).trim()
      : '';
    return name ? { status: 'picked', displayName: name } : { status: 'error', error: '选择本机程序失败，请重试' };
  } catch {
    return { status: 'error', error: '选择本机程序失败，请重试' };
  }
}

export const clearLocalAgentProgram = (driverId: string, invokeFn?: TauriInvokeFn) =>
  invokeVoid('clear_local_agent_program', { driverId }, '仅单机桌面版支持移除本机程序', '移除本机程序失败，请重试', invokeFn);
export type PairingTokenSaveOutcome = { ok: true; restartRequired?: true } | { ok: false; error: string };

export async function savePairingToken(
  serverUrl: string,
  token: string,
  invokeFn?: TauriInvokeFn
): Promise<PairingTokenSaveOutcome> {
  const inv = getInvoke(invokeFn);
  if (typeof inv !== 'function') return { ok: false, error: '系统凭据库通道不可用' };
  try {
    const restartRequired = await inv<unknown>('save_pairing_token', { serverUrl, token });
    return restartRequired === true ? { ok: true, restartRequired: true } : { ok: true };
  } catch (err) {
    return { ok: false, error: errText(err, '凭据库写入失败') };
  }
}
export interface PairingRestartOptions {
  recovery?: boolean;
}
export const restartPairingSession = (invokeFn?: TauriInvokeFn, options?: PairingRestartOptions) =>
  invokeVoid(
    'restart_for_pairing',
    options?.recovery ? { recovery: true } : undefined,
    '系统重启通道不可用',
    '重启失败',
    invokeFn
  );
export const clearPairingToken = (invokeFn?: TauriInvokeFn) =>
  invokeVoid('clear_pairing_token', undefined, '系统凭据库通道不可用', '凭据库清除失败', invokeFn);

export async function loadPairingToken(invokeFn?: TauriInvokeFn): Promise<PairingTokenLoadOutcome> {
  const inv = getInvoke(invokeFn);
  if (typeof inv !== 'function') return { ok: false, error: '系统凭据库通道不可用' };
  try {
    const raw = await inv<unknown>('load_pairing_token');
    if (raw === null || raw === undefined) return { ok: true, token: null };
    return typeof raw === 'string' ? { ok: true, token: raw.trim() || null } : { ok: false, error: '凭据库读取结果异常' };
  } catch (err) {
    return { ok: false, error: errText(err, '凭据库读取失败') };
  }
}

export type SettingsRefreshResult = 'ok' | 'failed' | 'stale';
export const LOCAL_PROGRAM_REFRESH_FAILED_MSG = '操作已完成，状态刷新失败，请重试';

export interface LocalProgramActionOutcome {
  error: string;
  stale?: boolean;
}

export async function runLocalAgentProgramAction(
  action: () => Promise<{ completed: true } | { completed: false; error?: string }>,
  refresh: () => Promise<SettingsRefreshResult>,
  isCurrent?: () => boolean
): Promise<LocalProgramActionOutcome> {
  const stillCurrent = () => (isCurrent ? isCurrent() : true);
  const res = await action();
  if (!stillCurrent()) return { error: '', stale: true };
  if (!res.completed) return { error: res.error ?? '' };
  const refreshed = await refresh();
  if (!stillCurrent() || refreshed === 'stale') return { error: '', stale: true };
  return refreshed === 'failed' ? { error: LOCAL_PROGRAM_REFRESH_FAILED_MSG } : { error: '' };
}
